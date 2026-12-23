/**
 * The global model catalog — facts that belong to a *model*, whoever serves it
 * (docs/api/capability-resolution-hld.md §3.2, "固有类"). How a platform spells a
 * model's thinking, or which of its tools it runs, is never here: that changes
 * with the server and lives in `platform.ts`.
 *
 * Rows live in `models/*.json` (built-in) and `<appDataDir>/models/*.json`
 * (user overrides/additions), compiled into `currentModelRegistry()`.
 *
 *   - `maxOutput`: the documented single-reply cap. Planning-only, and timid on
 *     purpose — see `modelLimits.ts`'s header for the two rules.
 *   - `strictSchemaModel`: documented (or measured) to follow a strict JSON
 *     schema. Lifts the auto tier *up* only (`jsonMode.ts`), so a stale row
 *     costs a missed upgrade, never a request that used to work.
 *   - `reasons: false`: no reasoning to encrypt — the Responses route asks for
 *     no `include` (OpenAI answers the pair with a 400; xAI's non-reasoning ids
 *     were never measured with it).
 */
import { currentModelRegistry, type IntrinsicFacts } from "../../modelCatalog";

/**
 * What the catalog says about one fact of this model, or undefined when no row
 * does. A relay alias like `特价 | qwen3.8-max` matches nothing; that model is
 * declared by hand.
 */
export function catalogFact<K extends keyof IntrinsicFacts>(fact: K, modelId: string): IntrinsicFacts[K] | undefined {
  return currentModelRegistry().catalogFact(fact, modelId);
}
