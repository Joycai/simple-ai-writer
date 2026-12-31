import i18n from "../../i18n";
import type { MessageContent, StreamMessage, ThinkingBlockCarry } from "./types";
import { unsendablePart } from "./mediaParts";

// ─── Message conversion ──────────────────────────────────────────────────────

export type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "document"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string }
  // Replayed verbatim, never constructed here — deliberately opaque so nothing
  // in this file is tempted to rebuild one. The API rejects a modified block.
  | { type: "thinking" | "redacted_thinking"; [k: string]: unknown };

export type AnthropicMessage = { role: "user" | "assistant"; content: AnthropicBlock[] };

export function parseJsonArgs(argsStr: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsStr) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Flatten a message's content down to plain text, dropping any images. */
function textOf(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function blocksOf(content: MessageContent): AnthropicBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((p): AnthropicBlock => {
    if (p.type === "text") return { type: "text", text: p.text };
    // Same backstop as the Gemini adapter: no spelling for a clip here.
    if (p.type !== "file" && p.type !== "image_url") throw unsendablePart("Anthropic", p);
    // Same data-URL parse as the Gemini adapter's inlineData conversion. A file
    // part becomes a `document` block — Anthropic's own PDF-input shape — so a
    // file that ever reaches this wire arrives as something it documents rather
    // than an unknown key.
    //
    // `image_url.detail` is dropped on purpose: this protocol has no spelling
    // for it (Anthropic resizes on its own terms), and inventing a key here
    // would be an unknown field on a wire that validates its blocks.
    const dataUrl = p.type === "file" ? p.file.file_data : p.image_url.url;
    const [meta, data] = dataUrl.split(",");
    const mediaType = meta.slice("data:".length).replace(";base64", "");
    return p.type === "file"
      ? { type: "document", source: { type: "base64", media_type: mediaType, data } }
      : { type: "image", source: { type: "base64", media_type: mediaType, data } };
  });
}

/**
 * The system instruction, pulled out of `messages`.
 *
 * Anthropic has no `system` role inside the message array (the mid-conversation
 * variant is model-gated and positional, which the callers here can't
 * guarantee), so every system message is hoisted to the top-level `system`
 * field. Content is flattened through `textOf` rather than assigned straight
 * across: a system message with `ContentPart[]` content would otherwise
 * serialize as `[object Object]`.
 */
export function extractSystem(messages: StreamMessage[]): string | undefined {
  const parts = messages
    .filter((m) => m.role === "system")
    .map((m) => textOf((m as { content: MessageContent }).content))
    .filter((t) => t.trim());
  return parts.length ? parts.join("\n\n") : undefined;
}

/**
 * OpenAI-shaped `StreamMessage[]` → Anthropic `messages[]`.
 *
 * Exported for the tests, and because the two structural rules below are worth
 * asserting directly rather than only through a streamed response.
 *
 * Anthropic is stricter than either other protocol about the message array:
 * the first entry must be `user`, and adjacent entries must alternate roles.
 * OpenAI accepts consecutive same-role turns and the agent loop produces them
 * (a tool round often appends assistant-then-assistant), so both are fixed up
 * here rather than left to 400 at request time.
 */
/**
 * The thinking blocks to replay for one assistant turn, or none.
 *
 * Dropped when they came from a different model: thinking blocks are bound to
 * the model that produced them, and this app lets the author switch models
 * mid-conversation. Another model won't reject them — it ignores them and bills
 * them as input anyway, which is the worst of both.
 */
function thinkingBlocksFor(msg: StreamMessage, modelId: string): AnthropicBlock[] {
  const carry = (msg as { _thinkingBlocks?: ThinkingBlockCarry })._thinkingBlocks;
  return carry && carry.modelId === modelId ? (carry.blocks as AnthropicBlock[]) : [];
}

export function convertToAnthropicMessages(
  messages: StreamMessage[],
  modelId: string,
): AnthropicMessage[] {
  const toolCallIdToName = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && "tool_calls" in m && m.tool_calls) {
      for (const tc of m.tool_calls) toolCallIdToName.set(tc.id, tc.function.name);
    }
  }

  const out: AnthropicMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];

    if (msg.role === "system") {
      i++; // hoisted into the top-level `system` field by extractSystem
      continue;
    }

    if (msg.role === "tool") {
      // Merge consecutive tool results into ONE user message. Anthropic requires
      // every tool_result for a turn to arrive together, and splitting them
      // across messages breaks the alternation rule as well.
      const content: AnthropicBlock[] = [];
      while (i < messages.length && messages[i].role === "tool") {
        const tm = messages[i] as { role: "tool"; tool_call_id: string; content: string };
        content.push({ type: "tool_result", tool_use_id: tm.tool_call_id, content: tm.content });
        i++;
      }
      out.push({ role: "user", content });
      continue;
    }

    if (msg.role === "assistant" && "tool_calls" in msg && msg.tool_calls) {
      out.push({
        role: "assistant",
        content: [
          // Ahead of the tool_use blocks, exactly as the model emitted them.
          // Required, not cosmetic: a tool call pauses the model mid-response,
          // and the reasoning that led to it has to still be there when the
          // result comes back. Omitting it doesn't error — the API silently
          // turns thinking off for the request, which is the harder failure to
          // notice.
          ...thinkingBlocksFor(msg, modelId),
          ...msg.tool_calls.map((tc) => ({
            type: "tool_use" as const,
            id: tc.id,
            name: tc.function.name || toolCallIdToName.get(tc.id) || "unknown_function",
            input: parseJsonArgs(tc.function.arguments),
          })),
        ],
      });
      i++;
      continue;
    }

    const regular = msg as { role: "user" | "assistant"; content: MessageContent };
    const content = blocksOf(regular.content);
    out.push({
      role: regular.role,
      content: regular.role === "assistant" ? [...thinkingBlocksFor(msg, modelId), ...content] : content,
    });
    i++;
  }

  // Drop a leading assistant turn, then merge same-role neighbours.
  while (out.length && out[0].role === "assistant") out.shift();
  const merged: AnthropicMessage[] = [];
  for (const m of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      // Both tool results and the author's own turns are `role: "user"` here,
      // so this merge can put them in one message — see labelAuthorText.
      prev.content.push(...(hasToolResult(prev) ? labelAuthorText(m.content) : m.content));
    } else {
      merged.push({ role: m.role, content: [...m.content] });
    }
  }
  return merged;
}

function hasToolResult(m: AnthropicMessage): boolean {
  return m.content.some((b) => b.type === "tool_result");
}

/**
 * Mark text that ends up sharing a message with tool results as the author's.
 *
 * Anthropic puts tool results in a `role: "user"` message, which is also where
 * the author's own turns live, and adjacent same-role messages have to be
 * merged. So a run that dies mid-tool-round — the result is appended, no
 * assistant turn follows, and the author then types something — produces one
 * message reading `[tool_result, "continue"]`. Their words are now inside the
 * envelope the model reads as tool output.
 *
 * That was observed doing real damage: three retries typed across a morning of
 * broken runs (`continue` / `retry` / `重试`) merged into a single `read_file`
 * result and were then re-sent on all 39 rounds of the next run, which spent
 * them as a standing order — "the user wants me to keep going" appeared in the
 * model's own reasoning long after those words had stopped meaning that.
 *
 * The label doesn't make stale words fresh; it makes them attributable, which
 * is the part this layer can honestly fix. A 【…】 tag is the same device the
 * assembled prompt uses for every other injected section, so it reads as
 * structure rather than as something the author typed.
 *
 * Only the merged-in blocks are labelled, and only when tool results are
 * actually present — an ordinary pair of consecutive user turns merges exactly
 * as it did before.
 */
function labelAuthorText(blocks: AnthropicBlock[]): AnthropicBlock[] {
  let labelled = false;
  return blocks.map((b) => {
    if (labelled || b.type !== "text") return b;
    labelled = true;
    return { type: "text", text: `${i18n.t("ai.instructions.authorMessage")}\n${b.text}` };
  });
}
