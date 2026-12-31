import type { ConnOptions } from "../ai/conn";
import { isOnOffCategory } from "../ai/reasoning";
import { effortMenuOnWire, resolveThinkingCategory } from "../ai/capabilities";
import { wireOf } from "../ai/platforms";
import { capabilityModelOf } from "../ai/relayUpstream";
import type { AgentRuntimeOptions } from "./runtime";

/**
 * How many times one run recovers from the output cap on its own.
 *
 * A long answer running into `max_tokens` once is ordinary, and a card for it
 * would be noise. Three in a row is not: either the model keeps trying to emit
 * something no single reply can hold, or the cap is configured far too low —
 * and every retry is another paid request. So the run recovers silently this
 * many times, then asks (see AgentRuntimeOptions.onTruncationLimit). Answering
 * 继续 grants the same allowance again.
 */
const TRUNCATION_RECOVERY_LIMIT = 3;

/** Whether a tool call's arguments survived the response intact. */
export function argumentsUsable(raw: string): boolean {
  if (!raw.trim()) return true; // a no-argument call legitimately sends ""
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}


export function createTruncationRecovery(opts: AgentRuntimeOptions) {
  /** Output-cap recoveries spent in this run — reset when the author grants more. */
  let truncationRecoveries = 0;
  /**
   * May the run recover from one more truncation?
   *
   * Silent for the first {@link TRUNCATION_RECOVERY_LIMIT}; past that the
   * author decides, because from here on the loop is spending money on requests
   * that keep getting cut off. A surface with no card to show says no — the
   * conservative answer, and the only honest one when nobody can be asked.
   */
  const mayRecoverFromTruncation = async (): Promise<boolean> => {
    truncationRecoveries++;
    if (truncationRecoveries <= TRUNCATION_RECOVERY_LIMIT) return true;
    if (!opts.onTruncationLimit) return false;
    const decision = await opts.onTruncationLimit(truncationRecoveries - 1);
    if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
    opts.onEvent({
      kind: "truncation-limit",
      recoveries: truncationRecoveries - 1,
      decision,
      at: Date.now(),
    });
    if (decision.action === "stop") return false;
    // 继续 buys the same allowance again, exactly like the round cap's 继续.
    truncationRecoveries = 0;
    return true;
  };
  return { mayRecoverFromTruncation, get attempt() { return truncationRecoveries; } };
}

// ── The thinking cut: retry, and stop deliberating for the rest of the run ──
//
// Checked whether or not the adapter threw — one that ends its stream
// quietly on abort must not fall through into "a text round with no text".
// Thinking off is sent only where the model's own dial offers it on this
// wire (a level menu with "off" the model takes, or an on/off switch), so
// the run never sends a value the author could not have picked; elsewhere
// each request carries a notice. "On this wire" is the dial's own reading
// (`effortMenuOnWire`): a model measured without an off level has its off
// rewritten to low (`effortOnWire`), which would keep it thinking.
// Where the model's own off is only its lowest level (`offSpelling:
// "lowest"` — Gemini 3, Claude), off is sent *and* the notice rides along:
// measured, an unset Gemini row already thinks at about its lowest level,
// so off alone left the retry thinking as much as the round that was cut,
// while off with the notice was the leanest on both vendors
// (capability-resolution-lld.md §9.12).
export function thinkingRetry(activeConn: ConnOptions, opts: AgentRuntimeOptions, round: number) {
  const wire = wireOf(activeConn);
  const category = resolveThinkingCategory({ thinkingCategory: activeConn.thinkingCategory, modelId: activeConn.modelId }, activeConn.standard, wire.platform);
  const offOnWire = effortMenuOnWire(category.menu, wire, capabilityModelOf(activeConn)).includes("off");
  const off = offOnWire || isOnOffCategory(category);
  const thinkingFallback = { off, nudge: !off || category.offSpelling === "lowest" };
  opts.onEvent({
    kind: "output-truncated",
    round,
    cause: "thinking-budget",
    thinkingOnly: true,
    recovery: {
      kind: thinkingFallback.off ? (thinkingFallback.nudge ? "thinking-low" : "thinking-off") : "answer-now",
      attempt: 1,
    },
    at: Date.now(),
  });
  return thinkingFallback;
}
