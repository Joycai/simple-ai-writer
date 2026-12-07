import type { ModelGroup } from "../ai/modelGroups";
/**
 * Dynamic tool routing based on active subagents.
 *
 * Rewrites the tool list and serverTools policy for the main agent:
 * - If search subagent is active: withhold the web server tools from main agent
 * - If vision subagent is active: strip read_image and read_lore_image from main agent
 * - If the imagegen subagent is NOT active: strip the three image tools
 * - If an export Beta is off: strip its tools (pptx / docx / xlsx)
 * - If the translation Beta is on AND a translation model is bound: append translate
 * - If any delegate-capable subagent is active and workspace exists: append delegate tool
 * - If the surface opts in (it can render the question card): append ask_author
 * - If the surface opts in AND the 命令行 Beta is on AND we run inside Tauri: append run_command
 * - If the surface opts in AND a usable writer is bound: finishPolicy → "handoff"
 */

import type { ToolId } from "./registry";
import type { FinishPolicy, ServerToolPolicy, TaskPreset } from "./presets";
import type { TaskWorkspaceHandle } from "./taskWorkspace";
import { subAgentModel, searchReadsPages, DELEGATE_KINDS, type SubAgentConfig, type SubAgentKind } from "./subagentModel";
import { isPptxExportEnabled } from "../pptx/flag";
import { isDocxExportEnabled } from "../docx/flag";
import { isXlsxExportEnabled } from "../xlsx/flag";
import { isTranslateEnabled } from "../translate/flag";
import { isAsrEnabled } from "../asr/flag";
import { isCliEnabled } from "../cli/flag";
import { distributionAllows, terminalAvailable } from "../distribution";
import { isMcpEnabled, readMcpServers } from "../mcp/config";
import { isGoogleSlidesAuthorized, isGoogleSlidesEnabled } from "../googleSlides";
import { IS_TAURI } from "../platform";
import { isOrchestratorEnabled } from "./packFlag";
import type { Model, Provider } from "../ai/configDb";
import { providerFor } from "../ai/routes";

interface RoutedTools {
  tools: ToolId[];
  /**
   * Which server tools the main model keeps: `"no-web"` when a live search
   * subagent took the web over (the code interpreter stays).
   */
  serverTools: ServerToolPolicy;
  /**
   * The preset's finish policy as routing leaves it — `"handoff"` when this
   * surface opted in and a usable writer is bound, the preset's own value
   * otherwise. Spread it like `tools`; a caller that ignores it silently keeps
   * the main model writing.
   */
  finishPolicy: FinishPolicy;
  /**
   * Whether a usable vision subagent took reading pictures over from the main
   * model — i.e. exactly the condition that stripped `read_image` /
   * `read_lore_image` above.
   *
   * Returned rather than re-derived at each surface for the reason
   * `resolveVisionConn` states: there should be **one** answer to "who reads
   * images here", and it should be computed where the strip decision is. Pass
   * it into `ToolContext.visionDelegate`; a read tool whose result names a
   * viewer has no other way to know which one is real.
   */
  visionDelegate: boolean;
  /**
   * Whether the live search subagent can open web pages (`searchReadsPages`).
   * Pass it into `ToolContext.searchReadsPages`; `delegate`'s description is
   * the one reader, and it must not offer page reading to a run whose search
   * subagent can only search.
   */
  searchReadsPages: boolean;
}

/**
 * Per-surface routing choices that are not derivable from the preset.
 *
 * `handoff` is one of these rather than a field on the preset because
 * `AGENT_ASSIST_PRESET` is shared: the chat assistant and the AiPanel's Agent
 * mode run the very same object, and only one of them is in scope today. A
 * surface opts in explicitly, which also makes "who has the writer" greppable
 * instead of inferred.
 */
export interface RouteOptions {
  /** May this surface end a run by handing off to the writer subagent? */
  handoff?: boolean;
  /**
   * Can this surface render the `ask_author` question card? Opt-in like
   * `handoff` and for the same reason: whether the card has anywhere to appear
   * is a property of the surface, unknowable where the presets are declared.
   * Off means the tool is *absent*, not refused — a batch run blocked on an
   * invisible card would hang the whole sweep.
   */
  askAuthor?: boolean;
  /**
   * May this surface dispatch tool packs (`run_pack`)? Opt-in like the others,
   * and for a structural reason on top of the usual one: a pack sub-run needs
   * the approval / plan channels *and* `selfConn` threaded through ToolContext,
   * which only chat does today. The tool additionally hides behind the
   * 助手工具包模式 Beta (`packFlag`) — off means absent.
   */
  packs?: boolean;
  /**
   * May this surface run shell commands (`run_command`)? Opt-in for the
   * `askAuthor` reason — the tool blocks on an approval card, and a batch run
   * blocked on a card nobody can see hangs the sweep. Gated further on the
   * 命令行 Beta (`lib/cli/flag`) and on running inside Tauri, where a shell
   * exists at all; any one no means absent, never a tool that refuses.
   */
  commands?: boolean;
  /** External MCP calls need a visible approval card. */
  mcp?: boolean;
  /** Only a current, explicit /settings request on the chat approval surface. */
  mcpSettings?: boolean;
  /** Google Slides tools require Lab toggle ON, connected account, Tauri, and an approval surface. */
  googleSlides?: boolean;
  /**
   * The provider list, so `searchReadsPages` can check the search model's wire
   * — not a per-surface choice like the rest, but carried here so the pricing
   * helpers that already forward `options` get it too. **Every run surface
   * passes it.** Absent means "price it": the row alone decides, which can
   * only over-count `delegate`'s description (the safe side for a budget, same
   * as `getToolDefinitions`' widest catalogue) — never shorten a real run's.
   */
  providers?: readonly Provider[];
  modelGroups?: readonly ModelGroup[];
}

/**
 * @param workspace the run's task-workspace handle, or undefined on a surface
 *   that has none. Taken as the handle rather than a boolean because the
 *   callers construct one unconditionally — `Boolean(handle)` was always true,
 *   so the guard it looked like never actually guarded anything. A subagent's
 *   findings have to land somewhere, so a surface without a workspace does not
 *   get `delegate` at all.
 */
export function routeTools(
  preset: TaskPreset,
  subs: Record<SubAgentKind, SubAgentConfig>,
  workspace: TaskWorkspaceHandle | undefined,
  models: Model[],
  options?: RouteOptions,
): RoutedTools {
  return route(preset, subs, workspace !== undefined, models, options);
}

/**
 * The Beta-flag → export-tool rule, shared by `route()` (the main preset) and
 * the export pack's own filtering (packs.ts): an export the author hasn't
 * turned on is *absent*, not refused. One function because the mapping carries
 * a non-obvious pairing — `read_doc_format` rides the docx flag — and two
 * hand-synced copies is how the next export format ships in one list and not
 * the other.
 */
export function applyExportFlags(tools: ToolId[]): ToolId[] {
  let out = tools;
  if (!isPptxExportEnabled()) {
    out = out.filter((t) => t !== "export_pptx");
  }
  if (!isDocxExportEnabled()) {
    const wordTools = new Set<ToolId>(["export_docx", "read_doc_format"]);
    out = out.filter((t) => !wordTools.has(t));
  }
  if (!isXlsxExportEnabled()) {
    out = out.filter((t) => t !== "export_xlsx");
  }
  return out;
}

/**
 * The toolset the next request *will* carry, for surfaces that estimate before
 * running. The chat store creates its task workspace at run start
 * (stores/agentStore taskWorkspace()), so an estimate taken while idle must
 * predict `delegate` present — asking for the real handle from a component
 * would create the workspace as a side effect of rendering a meter.
 */
export function routePlannedTools(
  preset: TaskPreset,
  subs: Record<SubAgentKind, SubAgentConfig>,
  models: Model[],
  options?: RouteOptions,
): RoutedTools {
  return route(preset, subs, true, models, options);
}

function route(
  preset: TaskPreset,
  subs: Record<SubAgentKind, SubAgentConfig>,
  hasWorkspace: boolean,
  models: Model[],
  options?: RouteOptions,
): RoutedTools {
  if (options?.mcpSettings) return {
    tools: IS_TAURI ? ["manage_mcp_settings"] : [],
    serverTools: "off", finishPolicy: "force-text", visionDelegate: false, searchReadsPages: false,
  };
  let tools = preset.tools.filter((id) => (id !== "run_command" || terminalAvailable()) && (id !== "translate" || distributionAllows("sakura")));
  // Usable, not merely enabled. A search subagent bound to a model without
  // web_search would otherwise take the main model's own browsing away
  // (serverTools: "off") and give nothing back — strictly worse than leaving
  // the switch alone.
  const live = (k: SubAgentKind) => subAgentModel(k, models, subs, options?.providers, options?.modelGroups) !== null;

  // Vision takes over reading images: strip local image reading tools from main agent.
  if (live("vision")) {
    tools = tools.filter((t) => t !== "read_image" && t !== "read_lore_image");
  }

  // The image tools exist only while the imagegen subagent can serve them —
  // this is what makes the settings switch *mean* something. Unlike vision,
  // which takes a capability away from a model that has its own, the main
  // model cannot draw at all: with no usable image binding the tools could
  // only collect an error, and a tool the model can see but that always fails
  // reads to the author as the assistant being broken rather than a feature
  // being off.
  if (!live("imagegen")) {
    const drawing = new Set<ToolId>(["generate_image", "edit_image", "redraw_lore_image"]);
    tools = tools.filter((t) => !drawing.has(t));
  }

  // A Beta feature is off by default, and off means *absent* rather than
  // refused: a tool the model can see but that answers "the author has not
  // enabled this" reads to the author as the assistant being broken, and
  // wastes a round finding out. Same argument as the image tools above.
  tools = applyExportFlags(tools);

  // If any delegate-capable subagent is enabled and we have an
  // active/provisional workspace, provide delegate. `imagegen` must not count:
  // it cannot hold the conversational sub-run `delegate` dispatches, so alone
  // it would add a tool with no valid kind to call.
  if (DELEGATE_KINDS.some(live) && hasWorkspace && !tools.includes("delegate")) {
    tools.push("delegate");
  }

  // Appended rather than stripped from a preset, like `delegate` above and
  // unlike `export_pptx`: it needs BOTH a Beta flag and a bound model, and
  // neither is knowable where the presets are declared. Two consequences worth
  // naming — a preset that lists it explicitly would still get it withheld
  // here, and `agentToolBudget.test.ts` (which measures the raw preset) cannot
  // see it, which is why that file gains its own assertion on the routed set.
  if (isTranslateEnabled() && live("translate") && !tools.includes("translate")) {
    tools.push("translate");
  }
  // Same shape as translate: a Beta flag and a bound `asr` model, both
  // unknowable at preset time; off means absent, never a tool that refuses.
  if (isAsrEnabled() && live("asr") && !tools.includes("transcribe_audio")) {
    tools.push("transcribe_audio");
  }

  // Appended for the surfaces that can render the question card (chat, the
  // task panel outside a batch run) — same shape as `translate` above, and the
  // same consequence: the raw-preset ratchet in agentToolBudget.test.ts cannot
  // see it, so its cost is pinned in that file's routed-tools assertion.
  if (options?.askAuthor && !tools.includes("ask_author")) {
    tools.push("ask_author");
  }

  // Appended like `delegate`, and gated like a Beta: off means absent, not
  // refused. The workspace requirement is the delegate's, for the same reason
  // — a pack's materials arrive as note paths and its report lands as a note,
  // so a surface without a workspace has no bus to run it on. The orchestrator
  // Beta is the thin tier whose ONLY write path this is — an orchestrator run
  // without run_pack could read and never act.
  if (
    options?.packs &&
    isOrchestratorEnabled() &&
    hasWorkspace &&
    !tools.includes("run_pack")
  ) {
    tools.push("run_pack");
  }

  // Three yeses, like run_pack: the surface can render the card, the author
  // turned the Beta on, and there is a shell to run in (the browser dev server
  // has none). Appended rather than listed on a preset for the usual reason —
  // none of the three is knowable where presets are declared — and so the raw
  // preset ratchet cannot see it; agentToolBudget.test.ts prices it in the
  // routed-tools assertion. docs/feature/agent/shell-command-plan.md §3.5.
  if (terminalAvailable() && options?.commands && isCliEnabled() && IS_TAURI && !tools.includes("run_command")) {
    tools.push("run_command");
  }

  if (options?.mcp && IS_TAURI && isMcpEnabled() && readMcpServers().some((s) => s.enabled)) {
    for (const id of ["discover_mcp_tools", "call_mcp_tool"] as const) {
      if (!tools.includes(id)) tools.push(id);
    }
  }

  if (options?.googleSlides && IS_TAURI && isGoogleSlidesEnabled() && isGoogleSlidesAuthorized()) {
    for (const id of ["google_slides_read", "google_slides_create", "google_slides_edit"] as const) {
      if (!tools.includes(id)) tools.push(id);
    }
  }

  // Search subagent takes over web search: withhold the web server tools from
  // the main agent — only those. The code interpreter is not something the
  // search subagent can do for it, so it stays on the main model's requests.
  const presetPolicy = preset.serverTools ?? "final-round-off";
  const serverToolsPolicy: ServerToolPolicy = live("search") && presetPolicy !== "off"
    ? "no-web"
    : presetPolicy;

  // The writer takes over the final round rather than a tool: it is the one
  // subagent no model chooses to use, so there is nothing to strip and nothing
  // to append — only the run's ending changes. `live` matters for the usual
  // reason: an enabled-but-unbound writer would leave the main model with no
  // ending at all.
  const finishPolicy: FinishPolicy =
    options?.handoff && live("writer") ? "handoff" : preset.finishPolicy;

  const searchModel = subAgentModel("search", models, subs, options?.providers, options?.modelGroups);
  const readsPages = searchModel === null ? false
    : options?.providers
      ? searchReadsPages(searchModel, providerFor(searchModel, options.providers))
      : searchModel.serverTools?.includes("web_extractor") ?? false;
  return {
    tools,
    serverTools: serverToolsPolicy,
    finishPolicy,
    visionDelegate: live("vision"),
    searchReadsPages: readsPages,
  };
}
