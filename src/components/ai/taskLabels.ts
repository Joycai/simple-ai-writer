import { type ContinueMode } from "../../stores/composerStore";
import { contextLabel } from "../../lib/ai/modelLabel";
import { baseName } from "../../lib/paths";

/**
 * Lore injection token-budget presets (see loreSelect / appStore). Presets cover
 * the common tiers; the adjacent number field takes any value in
 * [LORE_BUDGET_MIN, LORE_BUDGET_MAX] for large-context models.
 */

/** Compact token count: 1000000 → "1M", 32000 → "32k", 600 → "600".
 *  Shares contextLabel's scale so a window reads the same here and in the
 *  model picker's badge. */
export function formatBudget(n: number): string {
  return contextLabel(n) ?? String(n);
}

/** File name without its directory or `.md` extension. */
export function basename(path: string): string {
  return (baseName(path) || path).replace(/\.md$/i, "");
}

/** Which paragraph (1-based, blank-line separated) an offset falls in. */
export function paragraphIndexAt(text: string, offset: number): number {
  if (offset <= 0) return 1;
  return text.slice(0, offset).split(/\n{2,}/).length;
}

/**
 * The mode to start from, when the author has not said.
 *
 * An empty chapter can only be opened; a marked passage is almost always
 * marked *in order to* write from it; anything else is the traditional append.
 */
export function defaultContinueMode(content: string, hasTarget: boolean): ContinueMode {
  if (content.trim() === "") return "opening";
  return hasTarget ? "expand" : "end";
}
