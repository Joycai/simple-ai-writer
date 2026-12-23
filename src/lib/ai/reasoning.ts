/**
 * Thinking effort: the author's intent, and how each protocol family spells it.
 *
 * The four families all grew an effort dial, and their level names look almost
 * alike — which is the trap. `medium` on one vendor is silently folded into
 * `high` on another; `minimal`/`none` exist on some models and 400 on others;
 * one family wants a *token budget* rather than a level at all. So what is
 * stored on a model is **this app's own six-value vocabulary**, and each adapter
 * translates. Never let a provider's own spelling reach the config layer.
 *
 * See `docs/api/landscape.md` for the protocol facts and `docs/api/reasoning-plan.md`
 * for why the mapping is shaped this way.
 *
 * All four families are wired up (`reasoningBody`, plus `thinkingBody` for the
 * Anthropic `thinking` field). How one vendor spells it on its family is data
 * on its category (`openaiWire`, `forcing`), never a branch on the category id.
 */

import { thinkingAs, wireThinks } from "./capability/conditions";
import type { ProtocolFamily } from "./types";

/**
 * How hard the author wants this model to think.
 *
 * `default` (and an absent value, which every model configured before this
 * setting existed has) means **send nothing** and let the endpoint apply its own
 * default. That is the only choice that is safe on every relay: any field this
 * app volunteers is a field some gateway can reject outright.
 */
export type ReasoningEffort =
  "default" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Every legal *stored* value — the set `parseReasoningEffort` admits, not the
 * dial's menu. What a given model actually offers is its category's `menu`
 * (see `THINKING_CATEGORIES`); this superset exists only so a value stored
 * under one category still parses when the model is later read under another.
 *
 * `minimal`/`xhigh` are back (they were dropped when one universal 6-chip dial
 * served every model): now that the menu is per-category, they appear only on
 * the categories that actually accept them — Gemini's `minimal`, Qwen-Max's
 * `xhigh` — instead of on every model or none.
 */
const REASONING_EFFORTS: ReasoningEffort[] = [
  "default", "off", "minimal", "low", "medium", "high", "xhigh", "max",
];

/** Narrow a stored string to the union — the DB column is free text. */
export function parseReasoningEffort(v: unknown): ReasoningEffort | undefined {
  return typeof v === "string" && (REASONING_EFFORTS as string[]).includes(v)
    ? (v as ReasoningEffort)
    : undefined;
}

// ─── Which dialect of the thinking parameter a model speaks ───────────────────

/**
 * How this model wants its thinking configured.
 *
 * A protocol family is not enough to answer this: within one family the
 * parameter changed shape between model generations, and **the generation is
 * not recoverable from the model id** on a relay, where that id is free text the
 * author typed (`特价kiro | claude-opus-4-6-thinking`). So the author declares
 * it — they picked the relay and know what they bought; it is the code that
 * can't tell. See `docs/api/anthropic-plan.md` §3.
 *
 *   - `adaptive`  — the model decides when and how deeply to think; depth comes
 *                   from an effort level. Claude 4.6+.
 *   - `extended`  — a fixed thinking token budget per request. Claude 4.5 and
 *                   earlier. Also the shape Gemini 2.5 uses.
 *   - `switch`    — a bare on/off switch, spelled per family: on Anthropic
 *                   bodies `{type:"adaptive"|"disabled"}` and nothing else — no
 *                   `display`, no budget, and **no `output_config`**, which is
 *                   where family ④'s depth dial lives; on OpenAI-compatible
 *                   bodies a top-level `enable_thinking: bool` (Qwen's DashScope
 *                   compatible-mode — what the SDK docs put in `extra_body` is
 *                   just a top-level wire field). Declaring this dialect also
 *                   means "this endpoint has no depth dial at all". The samples
 *                   it was written for: MiniMax-M3's `/anthropic/v1/messages`
 *                   (`docs/api/landscape.md` §7 第四个样本) and Qwen3 on
 *                   DashScope — on both, thinking on the affected models
 *                   defaults to **off**, so sending the switch is the only way
 *                   the model thinks.
 *   - `none`      — this endpoint has no thinking parameter; send nothing.
 *
 * Absent means "assume the family's current generation" — see `defaultDialect`.
 */
type ThinkingDialect = "adaptive" | "extended" | "switch" | "none";

const THINKING_DIALECTS: ThinkingDialect[] = ["adaptive", "extended", "switch", "none"];

export function parseThinkingDialect(v: unknown): ThinkingDialect | undefined {
  return typeof v === "string" && (THINKING_DIALECTS as string[]).includes(v)
    ? (v as ThinkingDialect)
    : undefined;
}

// ─── Thinking categories (the author-facing choice) ───────────────────────────

/**
 * How a category's depth is expressed in the UI and on the wire.
 *
 *   - `levels` — an ordered menu of effort chips (its `menu`).
 *   - `onoff`  — a bare on/off toggle (MiniMax): "on" = adaptive, "off" = disabled.
 *   - `budget` — an on/off plus a numeric token budget (Claude 4.5-, Qwen).
 *   - `none`   — no control at all (`off`): send nothing.
 */
type ThinkingShape = "levels" | "onoff" | "budget" | "none";

/**
 * A named thinking-parameter preset the author picks per model.
 *
 * The dialect axis (`ThinkingDialect`) was too coarse to answer "which levels
 * does *this* model accept": DeepSeek and Qwen-Max are both OpenAI-family yet
 * one tops out at `high`+`max` and the other speaks `xhigh`; GLM cannot turn
 * thinking off at all. A category pins that per vendor/generation — each one
 * carries its own legal `menu`, its wire `dialect`, and (for budget shapes) a
 * token range — so the dial in the model editor and the one in chat render
 * exactly what the endpoint will accept, not a lowest-common-denominator six.
 *
 * `auto` is not a category id — it is the UI sentinel for "unset", which
 * `resolveThinkingCategory` (`capability/values.ts`) turns into the
 * platform's category for the id, else the family's default. `off` is a real
 * category (send nothing) so it can sit in the picker beside the others.
 */
export type ThinkingCategoryId =
  | "off"
  | "openai-generic" | "deepseek" | "qwen-budget" | "qwen-effort" | "glm" | "glm-effort" | "glm-switch" | "doubao"
  | "qwen4-chat" | "qwen4-responses" | "qwen4-anthropic"
  | "responses-effort"
  | "gemini3"
  | "gemini-interactions"
  | "claude-adaptive" | "claude-budget" | "minimax" | "doubao-switch";

export interface ThinkingBudgetSpec {
  min: number;
  max: number;
  default: number;
}

export interface ThinkingCategory {
  id: ThinkingCategoryId;
  /** i18n key for the picker chip label. */
  labelKey: string;
  /** i18n key for the hint under the picker. */
  hintKey: string;
  /**
   * Which protocol family this category is offered under, so the model editor
   * only shows Anthropic categories for an Anthropic provider. `off` is
   * family-agnostic and appended to every family's list regardless of this.
   */
  family: ProtocolFamily;
  /** The underlying wire dialect — drives `thinkingBody` on the Anthropic path. */
  dialect: ThinkingDialect;
  shape: ThinkingShape;
  /** Ordered legal effort levels for a `levels` dial; empty otherwise. */
  menu: ReasoningEffort[];
  /** The level a fresh model of this category should preselect (e.g. GLM → max). */
  defaultEffort?: ReasoningEffort;
  /** The level governs the *whole* response, not just thinking (Anthropic). */
  governsWholeResponse?: boolean;
  /** Token-budget bounds for a `budget`-shape category. */
  budget?: ThinkingBudgetSpec;
  /** Per-category override of the effort→wire string; falls back to the family map. */
  effortWire?: Partial<Record<Exclude<ReasoningEffort, "default">, string>>;
  /** A static fragment always merged into the request while this category is on. */
  extra?: Record<string, unknown>;
  /** Request fields that opt into the endpoint's summary at its default effort. */
  defaultBody?: Record<string, unknown>;
  /**
   * How a Chat Completions endpoint spells this category (family `openai`
   * only; absent = `effort`):
   *
   *   - `effort` — the standard `reasoning_effort`, `off` spelled `"none"`,
   *     plus the category's static `extra`.
   *   - `effort-or-disable` — `reasoning_effort` while on; off is the
   *     top-level `thinking:{type:"disabled"}` switch *alone*, because
   *     `"none"` does not stop these endpoints (DeepSeek, Doubao, GLM-5.2).
   *   - `switch-budget` — DashScope's `enable_thinking` boolean, plus
   *     `thinking_budget` while on and set.
   *   - `switch-effort` — `enable_thinking` with `reasoning_effort` beside it.
   *   - `thinking-type` — the `thinking.type` switch only; the endpoint drops
   *     `reasoning_effort` without a word (GLM before 5.3).
   */
  openaiWire?: "effort" | "effort-or-disable" | "switch-budget" | "switch-effort" | "thinking-type";
  /**
   * When a forced `tool_choice` is illegal on this category's endpoint:
   * `always` (MiniMax's enum is `auto|none`; Claude's manual thinking, which
   * never goes out off), or `while-thinking` (DashScope refuses it once
   * `enable_thinking` is true). Absent = never.
   */
  forcing?: "always" | "while-thinking";
  /**
   * Whether the endpoint thinks when the request says nothing — what an on/off
   * toggle shows for an unset effort. Absent = the family's habit (Anthropic
   * categories on, the rest off); see `thinkingIsOn`. The *display* only: what
   * the wire does is `unsetThinks` below.
   */
  defaultOn?: boolean;
  /**
   * What `off` becomes on the wire, for every category that has a dial:
   * `disable` — thinking really stops (`reasoning_effort:"none"`, the
   * `thinking:{type:"disabled"}` switch, `enable_thinking:false`); `lowest` —
   * the family has no true off and the request goes out at its lowest level,
   * still thinking (Gemini's LOW, Claude's adaptive at low / enabled with a
   * budget, GLM-5.3 which cannot stop). Read by `wireThinks`
   * (`capability/conditions.ts`); `wireThinks.test.ts` holds every category to
   * having one.
   */
  offSpelling?: "disable" | "lowest";
  /**
   * The endpoint thinks when the request sends nothing about it — measured or
   * documented. Absent = unknown: the endpoint's own default, which the app
   * cannot see. Unlike `defaultOn` this is about the wire, not a toggle.
   */
  unsetThinks?: true;
  /**
   * The endpoint heeds a `temperature` while this category's off is on the
   * wire. Absent = it does not, or nobody measured: the Anthropic family
   * leaves the field out whenever the category is not `off`
   * (`capability/conditions.ts` `temperatureHeard`), because the Messages API
   * takes 1 alone while thinking and a relay of it may refuse the rest.
   * A vendor fact, like `forcing`: MiniMax and 火山方舟 spell off the same
   * way, and only 火山方舟's Anthropic route heeds the value
   * (docs/issues/anthropic-temperature-thinking-off.md).
   *
   * `zeroIsUnset`: `0` there lands on the endpoint's default, not the
   * greediest pick — the drawer says so under the field.
   */
  temperatureWhenOff?: { zeroIsUnset?: true };
}

const QWEN4_CHAT_SUMMARY = { thinking_display: "summarized", preserve_thinking: true };

const QWEN4_EFFORT = {
  labelKey: "aiConfig.models.thinkingCatQwen4",
  hintKey: "aiConfig.models.thinkingCatQwen4Hint",
  shape: "levels",
  offSpelling: "disable",
  unsetThinks: true,
  menu: ["off", "low", "high", "xhigh"],
  effortWire: { minimal: "low", medium: "high", max: "xhigh" },
} satisfies Partial<ThinkingCategory>;

/**
 * The registry. One entry per vendor/generation the app knows how to spell.
 *
 * Adding support for another endpoint's thinking is one entry here plus its two
 * i18n strings — deliberately, so it never grows back into a per-vendor branch
 * in the adapters (`reasoningBody`/`forcesToolChoiceAuto` read these fields).
 */
export const THINKING_CATEGORIES: Record<ThinkingCategoryId, ThinkingCategory> = {
  // Family-agnostic; `family` is a placeholder (never used to filter — off is
  // appended to every family's list) and never reaches a family branch because
  // its `none` shape short-circuits `reasoningBody`/`thinkingBody`.
  off: {
    id: "off", labelKey: "aiConfig.models.thinkingCatOff", hintKey: "aiConfig.models.thinkingCatOffHint",
    family: "openai", dialect: "none", shape: "none", menu: [],
  },
  "openai-generic": {
    id: "openai-generic",
    labelKey: "aiConfig.models.thinkingCatOpenaiGeneric",
    hintKey: "aiConfig.models.thinkingCatOpenaiGenericHint",
    family: "openai", dialect: "none", shape: "levels",
    menu: ["off", "low", "medium", "high", "max"], offSpelling: "disable",
  },
  deepseek: {
    id: "deepseek",
    labelKey: "aiConfig.models.thinkingCatDeepseek",
    hintKey: "aiConfig.models.thinkingCatDeepseekHint",
    family: "openai", dialect: "none", shape: "levels",
    // No `medium`: DeepSeek folds it into `high`, so offering it would be a chip
    // that silently means another. `off` sends the disable switch (not
    // reasoning_effort:"none") — see reasoningBody.
    menu: ["off", "low", "high", "max"],
    openaiWire: "effort-or-disable", offSpelling: "disable",
  },
  "qwen-budget": {
    id: "qwen-budget",
    labelKey: "aiConfig.models.thinkingCatQwenBudget",
    hintKey: "aiConfig.models.thinkingCatQwenBudgetHint",
    family: "openai", dialect: "switch", shape: "budget",
    menu: [],
    budget: { min: 1, max: 32768, default: 4000 },
    openaiWire: "switch-budget", forcing: "while-thinking", offSpelling: "disable",
  },
  "qwen-effort": {
    id: "qwen-effort",
    labelKey: "aiConfig.models.thinkingCatQwenEffort",
    hintKey: "aiConfig.models.thinkingCatQwenEffortHint",
    family: "openai", dialect: "none", shape: "levels",
    // Qwen-Max tops out at `xhigh`, not `max`; `medium` between low and xhigh.
    menu: ["off", "low", "medium", "xhigh"],
    openaiWire: "switch-effort", forcing: "while-thinking", offSpelling: "disable",
  },
  "qwen4-chat": {
    ...QWEN4_EFFORT,
    id: "qwen4-chat", family: "openai", dialect: "none",
    openaiWire: "switch-effort", forcing: "while-thinking",
    extra: QWEN4_CHAT_SUMMARY,
    defaultBody: { enable_thinking: true, ...QWEN4_CHAT_SUMMARY },
  },
  "qwen4-responses": {
    ...QWEN4_EFFORT,
    id: "qwen4-responses", family: "responses", dialect: "none",
    defaultBody: { reasoning: { summary: "auto" } },
  },
  "qwen4-anthropic": {
    ...QWEN4_EFFORT,
    id: "qwen4-anthropic", family: "anthropic", dialect: "extended",
  },
  glm: {
    id: "glm",
    labelKey: "aiConfig.models.thinkingCatGlm",
    hintKey: "aiConfig.models.thinkingCatGlmHint",
    family: "openai", dialect: "none", shape: "levels",
    // GLM-5.3 cannot disable thinking, so there is no `off`; it defaults to max.
    menu: ["low", "high", "max"], defaultEffort: "max",
    extra: { thinking: { clear_thinking: false } },
    // No off in the menu; one carried in by an import still thinks.
    offSpelling: "lowest", unsetThinks: true,
  },
  // GLM-5.2 on 智谱's own endpoint: the one generation that both stops
  // thinking and takes a depth. `none` does *not* stop it (it thought as much
  // as `low`), so off is the disable switch, as on DeepSeek; and the endpoint
  // folds low/medium into high and xhigh into max, so two levels are real —
  // `max` thought ~35% more than `low` on the same problem (landscape.md §7
  // 第十四个样本).
  "glm-effort": {
    id: "glm-effort",
    labelKey: "aiConfig.models.thinkingCatGlmEffort",
    hintKey: "aiConfig.models.thinkingCatGlmEffortHint",
    family: "openai", dialect: "none", shape: "levels",
    menu: ["off", "high", "max"],
    openaiWire: "effort-or-disable", offSpelling: "disable",
  },
  // GLM before 5.3 (4.5 / 4.6 / 4.7 / 5 / 5.1) on 智谱's own endpoint: thinking
  // is on unless `thinking.type` says `disabled`, and `reasoning_effort` is
  // dropped without a word — any value, even a made-up one, is a 200 that
  // thinks as usual (landscape.md §7 第十四个样本). So the only real control is
  // the switch; a level menu here would be three chips that all mean "on".
  "glm-switch": {
    id: "glm-switch",
    labelKey: "aiConfig.models.thinkingCatGlmSwitch",
    hintKey: "aiConfig.models.thinkingCatGlmSwitchHint",
    family: "openai", dialect: "switch", shape: "onoff", menu: [], defaultOn: true,
    openaiWire: "thinking-type", offSpelling: "disable", unsetThinks: true,
  },
  doubao: {
    id: "doubao",
    labelKey: "aiConfig.models.thinkingCatDoubao",
    hintKey: "aiConfig.models.thinkingCatDoubaoHint",
    family: "openai", dialect: "none", shape: "levels",
    // 火山方舟's Doubao Seed: the same two fields as DeepSeek — the disable
    // switch for off, `reasoning_effort` for depth — but `medium` is a real
    // level here (it thought 1541 tokens where `max` thought 136 on the same
    // prompt), and the endpoint refuses `high` + `disabled` together, so off
    // must carry the switch alone (landscape.md §7 第十二个样本).
    menu: ["off", "low", "medium", "high"],
    openaiWire: "effort-or-disable", offSpelling: "disable",
    // Thinks when nothing is sent (第十二个样本).
    unsetThinks: true,
  },
  "responses-effort": {
    id: "responses-effort",
    labelKey: "aiConfig.models.thinkingCatResponsesEffort",
    hintKey: "aiConfig.models.thinkingCatResponsesEffortHint",
    family: "responses", dialect: "none", shape: "levels",
    // The family's full enum minus `minimal`. The top two are per model
    // (GPT-5.4 stops at xhigh, 5.5/5.6 take max — docs/api/responses.md §2.1)
    // and are deliberately *not* trimmed per model id: an out-of-range level
    // is a 400 that names the legal values, which is the endpoint's own
    // declaration and the same rule the Chat Completions categories follow.
    // The exception is a level refused behind a gateway that hides the 400's
    // reason — the capability table's `reasoningOff` / `effortMax` /
    // `effortMinimal`, which the dials read through `effortMenuOnWire`.
    menu: ["off", "low", "medium", "high", "xhigh", "max"], offSpelling: "disable",
  },
  gemini3: {
    id: "gemini3",
    labelKey: "aiConfig.models.thinkingCatGemini3",
    hintKey: "aiConfig.models.thinkingCatGemini3Hint",
    family: "gemini", dialect: "none", shape: "levels",
    // `off` maps to LOW (this family has no true off, and MINIMAL is not
    // taken everywhere) — see GEMINI_LEVEL.
    menu: ["off", "low", "medium", "high"], offSpelling: "lowest",
  },
  "gemini-interactions": {
    id: "gemini-interactions",
    labelKey: "aiConfig.models.thinkingCatGeminiInteractions",
    hintKey: "aiConfig.models.thinkingCatGeminiInteractionsHint",
    family: "gemini_interactions", dialect: "none", shape: "levels",
    // Interactions API uses lowercase `thinking_level` (`low/medium/high`, plus
    // `xhigh` via catalog effortProfile on Gemini 4 Neon/Hydrogen) and `thinking_summaries: "auto"`.
    menu: ["off", "low", "medium", "high"], offSpelling: "lowest",
  },
  "claude-adaptive": {
    id: "claude-adaptive",
    labelKey: "aiConfig.models.thinkingCatClaudeAdaptive",
    hintKey: "aiConfig.models.thinkingCatClaudeAdaptiveHint",
    family: "anthropic", dialect: "adaptive", shape: "levels",
    menu: ["off", "low", "medium", "high", "max"], governsWholeResponse: true,
    offSpelling: "lowest", unsetThinks: true,
  },
  "claude-budget": {
    id: "claude-budget",
    labelKey: "aiConfig.models.thinkingCatClaudeBudget",
    hintKey: "aiConfig.models.thinkingCatClaudeBudgetHint",
    family: "anthropic", dialect: "extended", shape: "budget",
    menu: [],
    budget: { min: 1024, max: 32768, default: 16384 },
    // Manual thinking refuses a forced tool_choice (only auto / none), and this
    // category always thinks on the wire — `off` goes out at the lowest budget —
    // so the forcing is downgraded every time. Adaptive has no such rule
    // (docs/api/anthropic-plan.md §3).
    forcing: "always",
    offSpelling: "lowest", unsetThinks: true,
  },
  minimax: {
    id: "minimax",
    labelKey: "aiConfig.models.thinkingCatMinimax",
    hintKey: "aiConfig.models.thinkingCatMinimaxHint",
    family: "anthropic", dialect: "switch", shape: "onoff", menu: [],
    forcing: "always", offSpelling: "disable", unsetThinks: true,
  },
  // Doubao Seed on 火山方舟's Anthropic-shaped route. It thinks unless told
  // not to, and the Claude categories cannot say "not": `claude-budget` sends
  // `enabled` whatever the level, `off` sends nothing (= thinking). The same
  // adaptive/disabled switch as MiniMax — but a forced `tool_choice` works
  // here with thinking on, so it is its own category rather than MiniMax's,
  // which downgrades forcing (landscape.md §7 第十二个样本).
  "doubao-switch": {
    id: "doubao-switch",
    labelKey: "aiConfig.models.thinkingCatDoubaoSwitch",
    hintKey: "aiConfig.models.thinkingCatDoubaoSwitchHint",
    family: "anthropic", dialect: "switch", shape: "onoff", menu: [],
    offSpelling: "disable", unsetThinks: true,
    // Off, 0.01 collapses 19–20 of 20 picks onto one answer; 0 is as spread
    // as no temperature; on, neither collapses (landscape.md §7 第十二个样本
    // 「B6 补测」). MiniMax, same spelling, takes the field and ignores it.
    temperatureWhenOff: { zeroIsUnset: true },
  },
};

/** Every category id, for narrowing a free-text DB column. */
const THINKING_CATEGORY_IDS = Object.keys(THINKING_CATEGORIES) as ThinkingCategoryId[];

/** Narrow a stored string to a category id — the DB column is free text. */
export function parseThinkingCategory(v: unknown): ThinkingCategoryId | undefined {
  return typeof v === "string" && (THINKING_CATEGORY_IDS as string[]).includes(v)
    ? (v as ThinkingCategoryId)
    : undefined;
}

/**
 * Whether a category can be spelled on this family — its own, or `off`, which
 * sends nothing and so belongs to every family. A declared category is
 * honoured only when it fits: the model editor offers same-family categories
 * alone, so a mismatch arrives from an imported bundle or a provider whose
 * standard was switched under an existing model — an `openai-generic` row
 * moved to a Responses provider would otherwise put `reasoning_effort` on a
 * wire that spells it `reasoning.effort`.
 */
export function fitsFamily(category: ThinkingCategory, family: ProtocolFamily): boolean {
  return category.shape === "none" || category.family === thinkingVocabularyOf(family);
}

/**
 * The family whose thinking categories a family speaks. Its own, except
 * DashScope's native protocol: its `parameters` take Chat Completions' thinking
 * fields under the same names (`enable_thinking` / `thinking_budget` /
 * `reasoning_effort`), so it borrows those categories rather than holding a
 * copy of each — `reasoningBody` spells them, the native adapter moves them
 * into `parameters` with the rest.
 */
function thinkingVocabularyOf(family: ProtocolFamily): ProtocolFamily {
  return family === "dashscope" ? "openai" : family;
}

/**
 * The category a legacy `thinkingDialect` becomes on this family, or
 * undefined when it has none there.
 *
 * Only to a category of the **same family**: the model row carries no family,
 * and an imported / hand-edited bundle can pair an OpenAI model with an
 * Anthropic-only dialect (`adaptive`/`extended`); without this guard that
 * would resolve to a Claude category and emit Anthropic fields
 * (`output_config`) onto an OpenAI request. Called only by the one-time
 * migration that rewrites such rows (`legacyThinking.ts`); nothing reads a
 * dialect at request time.
 */
export function migrateDialect(dialect: ThinkingDialect | undefined, family: ProtocolFamily): ThinkingCategory | undefined {
  switch (dialect) {
    case "adaptive":
      return family === "anthropic" ? THINKING_CATEGORIES["claude-adaptive"] : undefined;
    case "extended":
      return family === "anthropic" ? THINKING_CATEGORIES["claude-budget"] : undefined;
    // switch → the family's on/off category. openai keeps `thinkingBudget`
    // unset so it emits only `enable_thinking`, byte-identical to old `switch`.
    case "switch":
      return family === "anthropic" ? THINKING_CATEGORIES["minimax"] : THINKING_CATEGORIES["qwen-budget"];
    // `off` is family-agnostic (send nothing), safe on any family.
    case "none":
      return THINKING_CATEGORIES["off"];
  }
  return undefined;
}

/** Category ids offered in the model editor for a family, plus the always-present `off`. */
export function categoriesForFamily(family: ProtocolFamily): ThinkingCategoryId[] {
  const own = THINKING_CATEGORY_IDS.filter(
    (id) => id !== "off" && THINKING_CATEGORIES[id].family === thinkingVocabularyOf(family),
  );
  return [...own, "off"];
}

/**
 * On/off shapes store their state in `reasoningEffort`. The two helpers below
 * are the one definition of that mapping, shared by the model editor and the
 * chat dial so they can't drift.
 *
 * The asymmetry is real: MiniMax's thinking block is emitted *unconditionally*
 * by `thinkingBody` (undefined effort already yields `adaptive`), so "on" needs
 * no stored marker there. Qwen's switch rides `reasoningBody`, whose guard
 * drops an unset effort to "send nothing", so "on" must be a concrete non-off
 * value — the level itself is immaterial (only on-vs-off is read), so a fixed
 * marker is used.
 */
export function onEffort(category: ThinkingCategory): ReasoningEffort | undefined {
  return category.family === "openai" ? "high" : undefined;
}

/**
 * The stored effort after the model's category changes to `next` (undefined =
 * 自动): kept when the new menu offers it, else the category's own default,
 * else "default" (send nothing → endpoint default) — never `menu[0]`, which is
 * "off" for most categories and would silently disable thinking. Without this
 * a stale `off` or `medium` survives onto GLM-5.3, which 400s on both. An
 * on/off category has no menu and reads only off-vs-not, so every effort is
 * valid there and `off` must stay off.
 */
export function effortForCategory(next: ThinkingCategory | undefined, effort: ReasoningEffort): ReasoningEffort {
  if (effort === "default" || (next && isOnOffCategory(next))) return effort;
  if (next?.menu.includes(effort)) return effort;
  return next?.defaultEffort ?? "default";
}

/** Display aliases only: retain stored values and the runtime's fallback menu. */
export function effortForDisplay(category: ThinkingCategory, effort: ReasoningEffort): ReasoningEffort {
  return category.shape === "levels" && category.offSpelling === "lowest" && effort === "off"
    ? "low" : effort;
}

/** Collapse synonymous stops after route restrictions have removed refused levels. */
export function effortMenuForDisplay(category: ThinkingCategory, menu: readonly ReasoningEffort[]): ReasoningEffort[] {
  return [...new Set(menu.map((effort) => effortForDisplay(category, effort)))];
}

/**
 * Whether an on/off toggle should read as "on" for this stored effort — the
 * control's display only. Nothing on the wire is decided here: whether a
 * request thinks is `wireThinks` (`capability/conditions.ts`).
 */
export function thinkingIsOn(category: ThinkingCategory, effort: ReasoningEffort | undefined): boolean {
  if (effort === "off") return false;
  // Unset/default: the category says (GLM's switch thinks unless told not to),
  // else MiniMax defaults on and Qwen's switch defaults to send-nothing.
  if (effort === undefined || effort === "default") return category.defaultOn ?? category.family === "anthropic";
  return true;
}

/** Whether this category's dial is an on/off toggle rather than a level menu. */
export function isOnOffCategory(category: ThinkingCategory): boolean {
  // The onoff shape (MiniMax), plus Qwen's budget category — its `enable_thinking`
  // switch needs the same on/off control beside the token field.
  return category.shape === "onoff"
    || (category.shape === "budget" && category.dialect === "switch");
}

/** Whether this category exposes any dial at all (a level menu, on/off, or budget). */
export function categoryHasControl(category: ThinkingCategory): boolean {
  return category.shape !== "none";
}

/**
 * Whether a forced `tool_choice` must be downgraded to `auto` for this category.
 *
 * Two endpoints refuse a forced choice while thinking is on: MiniMax's Messages
 * implementation (always, its enum is `auto|none`) and Qwen on DashScope (only
 * while `enable_thinking` is true). Both callers that force treat a declined
 * call as their JSON-mode / handoff fallback cue, so downgrading only trades a
 * guaranteed 400 for that fallback firing one turn earlier. Learned-from-400
 * endpoints (DeepSeek V4) are handled separately, by `streamCompletion`'s
 * fallback executor and the learned store (`capability/learned.ts`).
 */
export function forcesToolChoiceAuto(
  category: ThinkingCategory,
  effort: ReasoningEffort | undefined,
): boolean {
  // An unknown state counts as not thinking, so only an effort that says "on"
  // downgrades: whether a model thinks unset is per model, and reading unknown
  // as on would strip the forcing from ones that don't (qwen3-vl-plus). Qwen
  // 3.7 / 3.8 do think unset, and most of them answer the forcing with a 400
  // the learned store then holds for that endpoint + model for a week — kept
  // that way on purpose (dashscope-native-plan.md §3, landscape.md §7 第二十二个样本).
  return category.forcing === "always"
    || (category.forcing === "while-thinking" && thinkingAs(wireThinks(category, effort), "off") === "on");
}

/**
 * OpenAI Chat Completions spells effort as a top-level `reasoning_effort`
 * string, and turns thinking off with the same field rather than a separate
 * switch. Its full enum is `none|minimal|low|medium|high|xhigh|max`; the two
 * values omitted here (`minimal`, `xhigh`) sit between levels this app already
 * offers, and "not every model supports every value" is a rule that applies to
 * the fringes first.
 *
 * DeepSeek and the other OpenAI-compatible endpoints accept the same field.
 * Vendor switch fields (`thinking: {type}`, `enable_thinking`) are deliberately
 * **not** sent unless the author declared the `switch` dialect on the model:
 * they are single-vendor spellings, and OpenAI's own endpoint rejects unknown
 * top-level arguments outright — so volunteering one would break the official
 * path to spell something `reasoning_effort: "none"` already says. With the
 * dialect declared, the statement inverts: this endpoint's thinking vocabulary
 * *is* the switch, so `enable_thinking` is sent and `reasoning_effort` is not
 * (on Qwen the two are documented as mutually exclusive — effort there
 * only distinguishes "off" from everything else).
 */
const OPENAI_EFFORT: Record<Exclude<ReasoningEffort, "default">, string> = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * The request-body fragment for this model's category + effort, or undefined to
 * send nothing at all.
 *
 * The `off`/`none` category sends nothing. An absent/default effort keeps
 * the endpoint's default depth and may request a reasoning summary. The `budget`
 * argument is read only by budget-shape OpenAI categories (Qwen); the Anthropic
 * budget travels through `thinkingBody` instead.
 */
export function reasoningBody(
  category: ThinkingCategory,
  effort: ReasoningEffort | undefined,
  budget?: number,
): Record<string, unknown> | undefined {
  // `off` and `auto→off` carry no control and send nothing.
  if (category.shape === "none") return undefined;
  // `default`/absent means send nothing, unchanged — the invariant every relay
  // depends on. On budget/onoff categories this means the author must turn
  // thinking on explicitly (pick a level, or flip the toggle to a non-off
  // effort); until then the request is byte-identical to before this existed.
  if (!effort || effort === "default") return category.defaultBody;
  const eff = effort as Exclude<ReasoningEffort, "default">;
  const on = eff !== "off";

  switch (category.family) {
    case "responses":
      // One nested object instead of the top-level field: `effort` reuses the
      // Chat Completions spelling (`off` → "none", which this family reads as
      // "no reasoning items, reasoning_tokens 0"). `summary` rides along only
      // while on — without it the stream carries no summary events at all,
      // same as Gemini's includeThoughts; "auto" lets the endpoint pick the
      // length (it echoes "detailed" — docs/api/responses.md §2.1).
      return {
        reasoning: on
          ? { effort: effortWire(category, eff, OPENAI_EFFORT), summary: "auto" }
          : { effort: OPENAI_EFFORT.off },
      };
    case "openai":
      switch (category.openaiWire ?? "effort") {
        case "switch-budget":
          // A bare `enable_thinking` boolean (DashScope compatible-mode), plus
          // the token budget when the author set one. Budget omitted while off
          // or unset, so a migrated switch model stays byte-identical.
          return {
            enable_thinking: on,
            ...(on && typeof budget === "number" ? { thinking_budget: budget } : {}),
          };
        case "switch-effort":
          // Qwen-Max: the switch and the level travel together (they are
          // documented as mutually exclusive with the *budget*, not each other).
          return on
            ? { enable_thinking: true, ...category.extra, reasoning_effort: effortWire(category, eff, OPENAI_EFFORT) }
            : { enable_thinking: false };
        case "thinking-type":
          // The switch alone: GLM before 5.3 ignores reasoning_effort, so
          // sending it would only dress a no-op up as a setting.
          return { thinking: { type: on ? "enabled" : "disabled" } };
        case "effort-or-disable":
          // DeepSeek (and Doubao on 火山方舟, GLM-5.2) turns thinking off with the disable switch, not
          // `reasoning_effort:"none"` — that field only tunes depth while on.
          // The switch is a **top-level** `thinking` object on the wire. The
          // vendor docs show it inside `extra_body`, but that is the Python
          // SDK's pass-through bag, not a field: sent literally, the endpoint
          // ignored the unknown key and kept thinking (verified 2026-09-03 on
          // Qianwen's DeepSeek V4 — docs/api/qianwen-compat-plan.md P1).
          return on
            ? { reasoning_effort: effortWire(category, eff, OPENAI_EFFORT) }
            : { thinking: { type: "disabled" } };
        case "effort":
          // openai-generic, glm — the standard top-level field, plus any static
          // fragment the category always carries (GLM's clear_thinking:false).
          return {
            ...(category.extra ?? {}),
            reasoning_effort: effortWire(category, eff, OPENAI_EFFORT),
          };
      }
    case "gemini": {
      const thinkingLevel = effortWire(category, eff, GEMINI_LEVEL);
      const disabled = category.offSpelling === "disable" && (!on || thinkingLevel === "MINIMAL");
      return {
        generationConfig: {
          thinkingConfig: {
            thinkingLevel,
            // Paired with the level on purpose for models that cannot stop:
            // thinking runs either way and is billed either way; this only
            // decides whether the reasoning comes back with the answer. When
            // thinking is genuinely disabled (e.g. Gemma 4 at MINIMAL), omit it.
            ...(disabled ? {} : { includeThoughts: true }),
          },
        },
      };
    }
    case "gemini_interactions": {
      const thinking_level = effortWire(category, eff, GEMINI_INTERACTIONS_LEVEL).toLowerCase();
      const disabled = category.offSpelling === "disable" && (!on || thinking_level === "minimal");
      return {
        generation_config: {
          thinking_level,
          ...(disabled ? {} : { thinking_summaries: "auto" }),
        },
      };
    }
    case "anthropic":
      // The `switch` (MiniMax) and `budget` (extended) categories have no
      // `output_config` — depth there is carried by `thinking` alone
      // (`thinkingBody`). Volunteering the field would be an unknown top-level
      // argument on an endpoint whose schema doesn't have one.
      if (category.dialect === "switch" || category.shape === "budget" || (!on && category.offSpelling === "disable")) return undefined;
      return { output_config: { effort: effortWire(category, eff, ANTHROPIC_EFFORT) } };
  }
}

/** The wire string for an effort: the category's own override, else the family map. */
function effortWire(
  category: ThinkingCategory,
  eff: Exclude<ReasoningEffort, "default">,
  base: Record<Exclude<ReasoningEffort, "default">, string>,
): string {
  return category.effortWire?.[eff] ?? base[eff];
}

/**
 * Gemini spells the level as an enum, in **upper case** — the lower-case
 * `thinking_level` seen in the guides belongs to the newer Interactions API, a
 * different surface (see `docs/api/landscape.md` §4.1).
 *
 * Three levels collapse. `off` maps to `LOW`, the least thinking every Gemini 3
 * model takes: the family has no way to turn thinking off at all, and
 * `MINIMAL` — the docs' "does not guarantee that thinking is off" — is not
 * taken everywhere: gemini-3.8-flash answered 400 "Thinking level MINIMAL is
 * not supported for this model" (landscape.md §7 第十八个样本).
 * An error for the one setting that asks for the least is the worst trade;
 * a few hundred extra thinking tokens on a model that would have taken
 * MINIMAL is the cheap one. So the UI's "off" is honestly "as little as any
 * Gemini 3 allows", and `minimal` follows it. `max` maps to `HIGH` because
 * the enum stops there.
 *
 * `thinkingBudget` — the older numeric form — is deliberately never sent: it
 * lives in the same object and is distinguished only by which models accept it,
 * and this app's Gemini support starts at 3, where the level enum is the
 * documented input.
 */
const GEMINI_LEVEL: Record<Exclude<ReasoningEffort, "default">, string> = {
  off: "LOW",
  minimal: "LOW",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "HIGH",
  max: "HIGH",
};

const GEMINI_INTERACTIONS_LEVEL: Record<Exclude<ReasoningEffort, "default">, string> = {
  off: "low",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "high",
};

/**
 * Anthropic spells effort in `output_config.effort`, and it governs the **whole
 * response** — prose, tool calls and thinking together — not just thinking
 * depth. That is why it is a second dial here rather than the same one.
 *
 * `off` maps to the lowest level rather than to `thinking: {type:"disabled"}`,
 * which is what "off" means literally. Three reasons, in order of weight:
 * several models reject `disabled` outright; the ones that accept it are
 * documented to occasionally emit tool calls as plain text once thinking is
 * gone; and the vendor's own advice for spending less is to lower effort rather
 * than to disable. So "off" here is honestly "as little as this model allows" —
 * the UI says so rather than promising a switch the protocol won't honour.
 *
 * `xhigh` is in this app's vocabulary but off the Claude categories' menu
 * (`claude-adaptive`), which sidesteps the one level Claude 4.6 lacks; its row
 * here only keeps the map total.
 */
const ANTHROPIC_EFFORT: Record<Exclude<ReasoningEffort, "default">, string> = {
  off: "low",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * The `thinking` field for a request, or undefined to send none.
 *
 * `display` is not negotiable per request here: the current Claude generation
 * defaults it to `"omitted"`, which returns thinking blocks whose text is an
 * empty string — billed in full, and useless to a UI that wants to show the
 * reasoning. Asking for `"summarized"` is what makes the feature visible at all.
 * The `switch` dialect is the one place it is left out, because that endpoint's
 * documented schema has no such field — and a compat layer that ignores unknown
 * keys and one that 400s on them are equally common (see `docs/api/landscape.md`
 * §7), so nothing is volunteered there that the docs don't name.
 *
 * `effort` reaches here only for `switch`, where on/off is the *entire* depth
 * vocabulary: with no `output_config` to carry a level, "as little as possible"
 * can only be said by turning thinking off. Every other dialect keeps the two
 * dials separate and ignores it.
 */
export function thinkingBody(
  dialect: ThinkingDialect,
  budgetTokens: number,
  effort?: ReasoningEffort,
): Record<string, unknown> | undefined {
  switch (dialect) {
    case "adaptive":
      return { thinking: { type: "adaptive", display: "summarized" } };
    case "extended":
      return { thinking: { type: "enabled", budget_tokens: budgetTokens, display: "summarized" } };
    case "switch":
      return { thinking: { type: effort === "off" ? "disabled" : "adaptive" } };
    case "none":
      return undefined;
  }
}

// ─── Reasoning content on the OpenAI-compatible wire ──────────────────────────

/**
 * Reasoning the model emitted, kept **verbatim together with the field name it
 * arrived under**, so it can be echoed back exactly as received.
 *
 * The field name travels with the text on purpose. Endpoints speaking the same
 * protocol disagree on what to call this, and an endpoint that sends one name
 * is the endpoint most likely to expect that same name back. Echoing what we
 * were given needs no knowledge of *which* vendor we are talking to — which is
 * the only version of this that survives the next provider.
 */
export interface NativeReasoning {
  /** The wire field it arrived under (`reasoning_content`, `reasoning`, …). */
  field: string;
  text: string;
  /**
   * The original reasoning as an opaque payload, when the endpoint hands out
   * only a summary in `text` (火山方舟's thinking summary, on by default from
   * Doubao Seed 2.1: `delta.encrypted_content`). Echoed beside `text` it lets
   * the model reason on its own thoughts across a tool round; without it the
   * next round still 200s but reasons on the summary. Bound to the model that
   * produced it, like `ThinkingBlockCarry` — another model cannot decrypt it.
   */
  encrypted?: { modelId: string; value: string };
}

/** The wire field an opaque reasoning payload rides under on a Chat Completions delta. */
export const ENCRYPTED_REASONING_FIELD = "encrypted_content";

/**
 * Field names carrying reasoning text on an OpenAI-compatible delta, in
 * preference order.
 *
 * OpenAI's own Chat Completions returns **no** reasoning content at all — only
 * a `reasoning_tokens` count — so anything found here comes from an endpoint
 * that extended the protocol. `reasoning_content` is the more widely mirrored
 * spelling; `reasoning` is the other one in circulation. Both are read, neither
 * is assumed: an endpoint that sends neither simply produces no reasoning, and
 * everything downstream behaves exactly as it did before this existed.
 *
 * Adding a name here is the whole cost of supporting another endpoint's
 * spelling — deliberately, so it never becomes a per-vendor branch.
 */
const REASONING_CONTENT_FIELDS = ["reasoning_content", "reasoning"] as const;

/**
 * Pull a reasoning fragment off one streamed delta, or null if it carries none.
 *
 * Non-string values are ignored rather than coerced: at least one endpoint
 * sends a structured `reasoning_details` array beside the plain field, and
 * `String(...)`-ing an object into the transcript would put "[object Object]"
 * in front of the author.
 */
// ─── Reasoning inlined into the answer text ───────────────────────────────────

const OPEN = "<think>";
const CLOSE = "</think>";

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function danglingPrefix(s: string, tag: string): number {
  for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) {
    if (s.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}

/**
 * Pulls an inline `<think>…</think>` block out of streamed answer text.
 *
 * Some endpoints don't separate thinking from the answer at all — they wrap it
 * in tags and send the whole thing as `content`. Left alone, that prose reaches
 * the manuscript: `{text}` chunks are what gets inserted into the document.
 *
 * Two properties make this safe to run on every response:
 *
 *   - **Only at the very start.** A response is treated as tag-wrapped only
 *     when `<think>` is the first non-whitespace thing in it, which is where
 *     the endpoints that do this always put it. A `<think>` appearing later is
 *     the author's own text — this is a writing app, and silently eating a
 *     passage would be far worse than leaving a stray tag visible.
 *   - **Tag-splitting is handled.** `<thi` + `nk>` arriving in two chunks is
 *     normal, so any tail that could still become a tag is held back rather
 *     than emitted as text.
 */
export function createThinkTagSplitter(): {
  push(text: string): StreamPiece[];
  /** Anything still held back when the stream ends. */
  flush(): StreamPiece[];
} {
  type Phase = "start" | "thinking" | "body";
  let phase: Phase = "start";
  let buf = "";

  const step = (out: StreamPiece[]): boolean => {
    if (phase === "start") {
      const lead = buf.length - buf.trimStart().length;
      const rest = buf.slice(lead);
      if (rest.startsWith(OPEN)) {
        buf = rest.slice(OPEN.length);
        phase = "thinking";
        return true;
      }
      // Still possibly the opening tag, split across chunks — wait for more.
      if (rest.length < OPEN.length && OPEN.startsWith(rest)) return false;
      phase = "body";
      return true;
    }
    if (phase === "thinking") {
      const at = buf.indexOf(CLOSE);
      if (at >= 0) {
        if (at > 0) out.push({ reasoning: buf.slice(0, at) });
        buf = buf.slice(at + CLOSE.length);
        phase = "body";
        return true;
      }
      const hold = danglingPrefix(buf, CLOSE);
      const safe = buf.slice(0, buf.length - hold);
      if (safe) out.push({ reasoning: safe });
      buf = buf.slice(buf.length - hold);
      return false;
    }
    if (buf) out.push({ text: buf });
    buf = "";
    return false;
  };

  return {
    push(text: string) {
      buf += text;
      const out: StreamPiece[] = [];
      while (step(out)) { /* phase changed — re-run against the same buffer */ }
      return out;
    },
    flush() {
      if (!buf) return [];
      // An unterminated block: report it as reasoning rather than as answer
      // text. The response was cut off mid-thought, and the tail is not prose
      // the author asked for.
      const out: StreamPiece[] = [{ [phase === "thinking" ? "reasoning" : "text"]: buf } as StreamPiece];
      buf = "";
      return out;
    },
  };
}

/** What the splitter emits — the two `StreamChunk` variants it can produce. */
export type StreamPiece = { text: string } | { reasoning: string };

export function readReasoningDelta(delta: Record<string, unknown>): NativeReasoning | null {
  for (const field of REASONING_CONTENT_FIELDS) {
    const v = delta[field];
    if (typeof v === "string" && v.length > 0) return { field, text: v };
  }
  return null;
}

/**
 * The opaque reasoning fragment on one streamed delta, or null. Measured as
 * one whole string on a single delta (landscape.md §7 第十二个样本, 2026-09-23);
 * the caller concatenates anyway, so a split payload survives too.
 */
export function readEncryptedReasoning(delta: Record<string, unknown>): string | null {
  const v = delta[ENCRYPTED_REASONING_FIELD];
  return typeof v === "string" && v.length > 0 ? v : null;
}
