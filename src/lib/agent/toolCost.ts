/**
 * What the agent toolset costs a request, in tokens.
 *
 * The tool schemas ride on **every** round of a run (runtime.ts sends them
 * unchanged each time), and for the assistant preset that is several thousand
 * tokens — more than most of the RAG layers the budget planner agonises over.
 * Yet until this module existed nothing that *planned* a request knew they were
 * there: `fixedContextChars` had no term for them, and `trimHistory` /
 * `planFold` measured messages against a ceiling that silently assumed a
 * toolless request. On a small local window that is the difference between
 * "trimmed to exactly the ceiling" and "several thousand tokens past it".
 *
 * Two numbers, because a run's toolset is not fixed for all time:
 *   - {@link plannedToolTokens} — what the *next* request will carry, for
 *     surfaces that budget before running.
 *   - {@link toolTokensOf} — what a concrete list costs, for the runtime
 *     reporting what it actually sent.
 */

import { estimateToolsTokens } from "../ai/tokenEstimate";
import { handoffToolDefinition } from "./handoff";
import type { Model } from "../ai/configDb";
import { loreCategoryIds } from "../profile/active";
import { effectiveInputCeiling } from "../context/budget";
import type { TaskPreset } from "./presets";
import { getToolDefinitions, partitionByGroup, type ToolId } from "./registry";
import { routePlannedTools, type RouteOptions } from "./routing";
import { subAgentModel, type SubAgentConfig, type SubAgentKind } from "./subagentModel";
import type { SearchableTools } from "./toolSearch";

/**
 * Memoised per (toolset × active lore categories).
 *
 * `getToolDefinitions` rebuilds every definition on each call — it has to, it
 * patches the active profile's category ids into the schemas — and the context
 * bar asks for this number on every render. The category ids belong in the key
 * for the same reason they are patched in the first place: opening a TTRPG
 * project after a novel changes the schemas, and a cache keyed on tool ids
 * alone would keep serving the novel's measurement.
 */
const cache = new Map<string, number>();

export function toolTokensOf(
  ids: readonly ToolId[],
  searchable?: SearchableTools,
  /** Changes `delegate`'s description — see `RoutedTools.searchReadsPages`. */
  searchReadsPages = false,
  imageModel?: Model | null,
): number {
  if (ids.length === 0) return 0;
  const catalogue = searchable ? JSON.stringify(searchable) : "*";
  const imageKey = imageModel ? JSON.stringify([imageModel.name, imageModel.modelId, imageModel.caps?.edit, imageModel.caps?.maxRefs]) : "";
  const key = `${imageKey}|${ids.join(",")}|${loreCategoryIds().join(",")}|${catalogue}|${searchReadsPages ? "pages" : ""}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const tokens = estimateToolsTokens(getToolDefinitions(ids, searchable, searchReadsPages, imageModel));
  cache.set(key, tokens);
  return tokens;
}

/**
 * What the `handoff` tool adds to every round of a run that ends in one.
 *
 * Measured separately because it is not a registry tool: it never appears in a
 * preset's `tools`, so `toolTokensOf` cannot see it, and leaving it out would
 * repeat exactly the defect this module was written to fix — a ceiling that
 * silently assumes a schema the request actually carries.
 */
let handoffTokens = 0;
export function handoffToolTokens(): number {
  if (!handoffTokens) handoffTokens = estimateToolsTokens([handoffToolDefinition()]);
  return handoffTokens;
}

/**
 * Tokens the next request under `preset` will spend on tool schemas.
 *
 * Measured off the *routed* toolset — what the run will actually put on the
 * wire — rather than the raw preset: routing strips the image tools when a
 * vision subagent is live, drops `export_pptx` / `export_docx` / `export_xlsx`
 * when their Beta switches are off, and appends `delegate`. A budget taken from the unrouted preset describes a
 * request nobody sends.
 *
 * And measured off the **resident** half of that toolset only. The deferred
 * groups (`lore_write` / `lore_organize`) load when the author approves a lore
 * plan, and the plan gate is created fresh for every run (`createPlanGate()` in
 * the stores) — so a request planned *before* a run starts cannot be carrying
 * them, ever. (`file_ops` / `image` are the exception: a conversation that has
 * used one starts its next run with it loaded — see `toolSearch.groupsUsedIn`
 * — and this does not count that. The runtime shrinks its ceiling for them the
 * same way, so the miss is a meter reading low, not a window overflowing.) Counting them anyway is what this used to do, and it made every
 * assistant meter over-report by ~5.4k: on a 32k local model that was the
 * difference between "the knowledge base gets a layer" and "the knowledge base
 * gets zero", charged against schemas that were not on the wire.
 *
 * A mid-run plan approval does grow the toolset past this number. That case is
 * the runtime's to handle, and it does: `runAgent` shrinks its own message
 * ceiling by the loaded group's measured cost at the moment it loads
 * (edit-loop-plan.md §13) — the one place that *knows* the load happened,
 * where a planner can only guess.
 */
export function plannedToolTokens(
  preset: TaskPreset | null,
  subs: Record<SubAgentKind, SubAgentConfig>,
  models: Model[],
  options?: RouteOptions,
): number {
  if (!preset) return 0;
  const routed = routePlannedTools(preset, subs, models, options);
  const { resident, searchable } = partitionByGroup(routed.tools, preset.residentGroups);
  return (
    toolTokensOf(resident, searchable, routed.searchReadsPages, subAgentModel("imagegen", models, subs, options?.providers, options?.modelGroups)) +
    (routed.finishPolicy === "handoff" ? handoffToolTokens() : 0)
  );
}

/**
 * The subtraction itself, floored at 1 — never 0. `trimHistory` and the
 * runtime's checkpoint nudge both read a falsy ceiling as "no ceiling, don't
 * trim", so letting the clamp land on 0 would switch trimming OFF at exactly
 * the moment the schemas outgrew the window — the silent-overflow mode this
 * module exists to prevent, on precisely the smallest-window models. 1 means
 * "trim to almost nothing", which is the honest instruction for that state
 * (the run is pathological either way; the pre-flight gate is where that
 * surfaces, not here).
 */
function flooredCeiling(ceiling: number, toolTokens: number): number {
  return Math.max(1, ceiling - toolTokens);
}

/**
 * The ceiling a run's **messages** must fit under: the input ceiling minus the
 * tool schemas.
 *
 * Every surface that starts a tool run needs this exact subtraction, and each
 * of them writing it out is how the last drift happened — the chat's compaction
 * trigger and its history trimming already disagreed once (see
 * `agent/contextBreakdown`). One function, one definition.
 *
 * Mirrors `ContextBudgetPlan.messageCeilingTokens` for the surfaces that don't
 * build a full context-budget plan (chat, roleplay).
 */
export function messageCeilingFor(
  contextSize: number | undefined,
  utilization: number,
  preset: TaskPreset | null,
  subs: Record<SubAgentKind, SubAgentConfig>,
  models: Model[],
  options?: RouteOptions,
): number {
  const toolTokens = plannedToolTokens(preset, subs, models, options);
  return flooredCeiling(effectiveInputCeiling(contextSize, utilization, toolTokens), toolTokens);
}

/**
 * The same subtraction for a toolset that is **already resolved** — a pack
 * sub-run hands `runAgent` its preset verbatim, with no routing and no
 * handoff, so `messageCeilingFor` (which measures the *routed* toolset) would
 * price a request that sub-run never sends. Same resident-only accounting,
 * same floor; only the toolset's provenance differs.
 */
export function messageCeilingForTools(
  contextSize: number | undefined,
  utilization: number,
  tools: readonly ToolId[],
  residentGroups?: TaskPreset["residentGroups"],
): number {
  const { resident, searchable } = partitionByGroup(tools, residentGroups);
  const toolTokens = toolTokensOf(resident, searchable);
  return flooredCeiling(effectiveInputCeiling(contextSize, utilization, toolTokens), toolTokens);
}

/** Test seam — the memo is keyed on live profile state. */
export function __resetToolCostCache(): void {
  cache.clear();
  handoffTokens = 0;
}
