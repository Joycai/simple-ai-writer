/**
 * Capability packs — the per-project "what can I ask for" declaration.
 *
 * A pack is purely **additive**: it contributes predefined tasks (标书应答,
 * 小说续写…) and knowledge-base categories (which are also the
 * `.ai-writer/lore/` folder layout), and may reword the 【…】 context-block
 * labels *for its own tasks*. It does not own the app's vocabulary, the
 * document model, or the AI's persona — those are app-level and uniform, so a
 * project with no packs at all is a perfectly usable "knowledge base + neutral
 * tasks" workspace. There used to be a "primary pack" that decided those
 * dimensions; it was removed because it made packs unequal and made the agent
 * assume a domain role the author never asked for. Adding a new kind of
 * writing is still a new pack, not a new branch in `TaskKind`.
 *
 * A project's pack selection (plus its user-defined categories) is stored at
 * `.ai-writer/profile.json` (see ./store). The novel pack is the default, so
 * every project that predates this file keeps its categories and task menu.
 */

/**
 * One knowledge-base category. `id` doubles as the directory name under
 * `.ai-writer/lore/`, which is why ./store validates it before anything on disk
 * is touched.
 */
export interface ProfileCategory {
  id: string;
  labelZh: string;
  labelEn: string;
  /**
   * The category's **type schema**: which facets and which images entries of
   * this category are expected to have (外貌 / 组织架构 / 人设图…).
   *
   * Absent — never an empty array, see `parseCategory` — for a category with no
   * schema: every user-defined category, the `custom` bucket, and any category
   * whose declaring pack is currently disabled. That absence *is* the degraded
   * state a disabled pack falls back to, so every consumer must read "no
   * slots" as "an ordinary entry", never as an error.
   */
  slots?: FacetSlot[];
  imageSlots?: ImageSlot[];
}

/**
 * One **facet slot** of a category's schema — "外貌", "装扮", "组织架构".
 *
 * A slot is a *classification and a prompt hint*, never an injection rule: the
 * only facet fields `selectLore` reads are the file's own `keys` / `group` /
 * `priority` / `mode`, so a slot whose declaring pack got disabled costs the
 * author the grouping and the nudges — and changes what the model sees by not
 * one character. See `docs/feature/lore/lore-entry-type-plan.md` §4 for the invariants.
 */
export interface FacetSlot {
  /**
   * Stable id, written into a facet's `slot` frontmatter and (phase 3) offered
   * as a tool-schema enum value. Same portable slug rule as a category id
   * (`CATEGORY_ID_RE`): it has to survive as an unquoted YAML scalar and as a
   * JSON enum member.
   */
  id: string;
  labelZh: string;
  labelEn: string;
  /** What belongs in this facet — the AI checklists read it (phase 3). */
  hintZh?: string;
  hintEn?: string;
  /**
   * Entries of this category usually have this facet, so its absence is worth
   * pointing out. A nudge, never a validation — nothing refuses to save.
   */
  expected?: boolean;
  /**
   * What a *newly created* facet of this slot is pre-filled with.
   *
   * Nested rather than flattened on purpose: a flattened `mode`/`priority`
   * would read as "the slot's injection behaviour", and the whole design rests
   * on these being **materialised into the file at creation time** rather than
   * resolved from the schema at read time. Written out, the file keeps its full
   * injection semantics after the pack that suggested them is gone.
   */
  defaults?: FacetSlotDefaults;
}

/** The frontmatter a new facet of a slot starts with. See `FacetSlot.defaults`. */
export interface FacetSlotDefaults {
  mode?: "auto" | "always" | "manual";
  priority?: number;
  group?: string;
  keys?: string[];
}

/**
 * One **image slot** of a category's schema — 人设图 / 建筑图 / 概念图.
 *
 * No behaviour fields: gallery images are never conditionally injected, so a
 * slot here is only how the gallery groups them and what it asks the author for.
 */
export interface ImageSlot {
  id: string;
  labelZh: string;
  labelEn: string;
  hintZh?: string;
  hintEn?: string;
  expected?: boolean;
}

/**
 * The context blocks a prompt is assembled from. Ids are stable; only the
 * author-facing wording varies per profile — see `DEFAULT_SECTION_LABELS` and
 * `bundleToMessages` in lib/context/rag.ts.
 */
export type SectionId =
  | "knowledge"
  | "additionalKnowledge"
  | "outline"
  | "priorAll"
  | "priorRecap"
  | "prevTail"
  | "recent"
  | "selection"
  | "requirement"
  | "currentFile";

/**
 * What shape a project's documents have.
 *
 * Since packs became purely additive this is **app-level and always all-on**
 * (`DEFAULT_DOC_MODEL`): every project gets the spine, the prior-document
 * bridge and rolling memory, and simply doesn't use what it doesn't need.
 * The type (and the `docModel()` accessor) survives as the seam a future
 * per-project setting would plug into — consumers keep reading flags instead
 * of assuming them.
 */
export interface DocModel {
  /**
   * Documents form an ordered spine of volumes and chapters
   * (`.ai-writer/outline.json`) — the outline panel and full outline view.
   * False for collections of independent pieces, where an "order" is noise.
   */
  ordered: boolean;
  /**
   * A continuation is given the preceding documents: a recap of everything
   * before (【全书前情】) plus the previous document's ending (【上一章结尾】).
   * Requires `ordered` to mean anything — "previous" needs an order.
   */
  priorContext: boolean;
  /**
   * Per-document rolling summary memory (`.ai-writer/memory/`, 【前情提要】),
   * which compacts a long document so its own earlier parts stay in context.
   * Pointless for short pieces that fit whole.
   */
  memory: boolean;
}

/**
 * The UI-side vocabulary — what a document, a folder of them, and the
 * knowledge base are *called* on screen and inside prompt templates.
 *
 * App-level and uniform since packs became additive: every project's knowledge
 * store is a 知识库, every file a 文档, whatever packs are enabled. Packs used
 * to override these (章节/卷/设定库 for a novel, 企业知识库 for bids), which
 * required a "primary pack" to arbitrate; uniform wording is what lets that
 * concept go.
 *
 *   - `doc`         what one document is called: 文档
 *   - `group`       what a folder of them is called: 分组
 *   - `kb`          the knowledge base's display name: 知识库
 *   - `entry`       one knowledge-base entry, in counts and chips: 条目
 *   - `filesHeader` the sidebar file-panel header
 *   - `emptyEyebrow` the decorative eyebrow on an empty document
 */
type TermId = "doc" | "group" | "kb" | "entry" | "filesHeader" | "emptyEyebrow";

/**
 * One term, per language. English needs a plural for count contexts
 * ("3 chapters"); `enPlural` defaults to `en + "s"`. Chinese has no plural.
 */
interface TermLabel {
  zh: string;
  en: string;
  enPlural?: string;
}

/**
 * Which tool set a task runs on. Resolved to a concrete preset by
 * `lib/agent/presets`; kept as a small enum here so a profile never has to
 * name a preset object.
 *
 *   - `none` — a single stateless completion. Fans out into several drafts.
 *   - `read` — may read lore, chapters and memory before writing (续写).
 *   - `write` — reads, and authors **files**: create/append/edit/verify plus
 *     the deliverable exports. Not the knowledge base, not pictures, not
 *     memory. The tier a task declares when its product is a document rather
 *     than a change to the project's own state.
 *   - `full` — the whole toolset, including L1 writes and `propose_edit`.
 *
 * `write` exists because `full` is not free: its schemas ride on every round,
 * and on a 32k local model they alone exceed the input ceiling (see
 * `contextForecast.test.ts`). A task that never touches the knowledge base
 * should not pay for the tools that do — see `presetForTools`.
 *
 * Anything other than `none` runs the agent loop, and therefore produces a
 * single draft: every round reports into one shared execution log, and the
 * write-capable set additionally can't have concurrent runs touching one lore
 * folder. See `draftCountFor`.
 */
export type TaskTools = "none" | "read" | "write" | "full";

/**
 * Where a task's result belongs once the author accepts it.
 *
 *   - `append`   — spliced in at the continuation anchor (续写)
 *   - `replace`  — overwrites the selected passage (润色 / 改写)
 *   - `detached` — nothing implied; the author inserts it if they want it
 */
export type TaskTarget = "append" | "replace" | "detached";

/**
 * One thing the author can ask for.
 *
 * A task is a **prompt plus a tool set**, and the rest of these fields are the
 * behaviour that used to be inferred from a hardcoded `TaskKind` union: how the
 * result lands, whether a selection is required, which controls the panel shows.
 * Expressing them as data is what lets a profile carry a different *number* and
 * *kind* of tasks — 「生成遭遇表」 for a module, 「三版标题」 for copy.
 */
export interface TaskDef {
  /**
   * Stable id. Three things key off it, so renaming one is a breaking change:
   * the `scene` of a user prompt template that overrides its instruction, the
   * `task` column in `token_usage`, and the execution log's label.
   */
  id: string;
  /**
   * i18n key for the label — preferred, and what the built-ins use so their
   * existing translations keep working. A profile written by hand (in
   * `profile.json`, where new i18n keys can't be added) uses `labelZh`/`labelEn`
   * instead. `taskLabel()` is the single place that resolves the two.
   */
  labelKey?: string;
  labelZh?: string;
  labelEn?: string;
  /** Same arrangement for the one-line description shown on the segment. */
  descKey?: string;
  descZh?: string;
  descEn?: string;
  /**
   * i18n key of the built-in instruction. A user prompt template whose `scene`
   * equals this task's id overrides it. For a `freeform` task this is a briefing
   * *prefix* the author's own text is appended to (empty = no prefix).
   */
  instructionKey?: string;
  tools: TaskTools;
  target: TaskTarget;
  /** Won't run without a committed selection (润色 / 改写 / 总结). */
  needsSelection?: boolean;
  /**
   * Continuation semantics, as one switch because they are one feature: the
   * result appends at an anchor rather than replacing, prior-document context is
   * offered, and the panel shows the length, 承接/独立 and outline/knowledge
   * controls. Only meaningful with `target: "append"`.
   */
  continuation?: boolean;
  /** Shows the reference-window + extra-requirement controls (edit tasks). */
  referenceWindow?: boolean;
  /** The author types the instruction themselves (自定义). */
  freeform?: boolean;
  /**
   * Offers a batch mode: run this task once per clause of the open document
   * (split by headings/numbering), assembling results into an output file.
   * Only meaningful for selection-driven tasks — the batch runner feeds each
   * clause through the selection slot. See stores/batchStore.
   */
  batch?: boolean;
  /**
   * Id of the task the panel's "Agent 模式" toggle switches to. Modelled as a
   * pointer rather than a boolean so the agent task stays an ordinary entry with
   * its own prompt and tool set, instead of a second meaning for this one.
   */
  agentTaskId?: string;
  /** Reachable programmatically but not offered as a segment (the agent task). */
  hidden?: boolean;
}

export interface WorkspaceProfile {
  /** Stable identifier; also the lookup key for built-in profiles. */
  id: string;
  labelZh: string;
  labelEn: string;
  /**
   * The knowledge-base categories this pack contributes, in display order.
   * May be empty for a pack that only brings tasks. The app-level `custom`
   * category always exists regardless (see resolve.ts), so no pack declares it.
   */
  categories: ProfileCategory[];
  /**
   * The tasks this pack contributes, in display order. A task whose id matches
   * one of `DEFAULT_TASKS` *overrides* that base task (typically to re-point
   * its instruction at domain wording — see `NOVEL_PROFILE`); any other id is
   * appended to the menu as this pack's own entry.
   */
  tasks: TaskDef[];
  /**
   * Section-label overrides, applied only when assembling *this pack's* tasks.
   * Anything absent falls back to `DEFAULT_SECTION_LABELS`, so a partial or
   * hand-written pack still produces a complete prompt. `knowledge` is
   * deliberately never overridden by built-ins: the knowledge base is called
   * 知识库 everywhere.
   */
  sections: Partial<Record<SectionId, string>>;
}

/** The app-level document model: everything on, for every project. */
export const DEFAULT_DOC_MODEL: DocModel = {
  ordered: true,
  priorContext: true,
  memory: true,
};

/**
 * The base task menu — 续写/改写/润色/总结, 图示页面 (`htmlArtifact`), and the
 * two freeform ones (自定义, agent).
 *
 * These are app-level rather than copied per pack because they are
 * domain-neutral: 续写/改写/润色/总结 mean the same thing for a chapter, a scene
 * and a landing page. They are always present whatever packs are enabled; a
 * pack adds its own tasks on top and may *override* a base task by declaring
 * its id (see `resolve.ts`).
 *
 * `continuation` implies `target: "append"`; `referenceWindow` goes with editing
 * an existing passage. Both mirror exactly what the hardcoded `TaskKind` branches
 * did, so the built-ins behave as they did before tasks became data.
 */
export const DEFAULT_TASKS: readonly TaskDef[] = [
  {
    id: "continue",
    labelKey: "ai.tasks.continue",
    descKey: "ai.tasks.continueDesc",
    instructionKey: "ai.instructions.continue",
    tools: "read",
    target: "append",
    continuation: true,
  },
  {
    id: "rewrite",
    labelKey: "ai.tasks.rewrite",
    descKey: "ai.tasks.rewriteDesc",
    instructionKey: "ai.instructions.rewrite",
    tools: "none",
    target: "replace",
    needsSelection: true,
    referenceWindow: true,
  },
  {
    id: "polish",
    labelKey: "ai.tasks.polish",
    descKey: "ai.tasks.polishDesc",
    instructionKey: "ai.instructions.polish",
    tools: "none",
    target: "replace",
    needsSelection: true,
    referenceWindow: true,
  },
  {
    id: "summary",
    labelKey: "ai.tasks.summary",
    descKey: "ai.tasks.summaryDesc",
    instructionKey: "ai.instructions.summary",
    tools: "none",
    // A summary is *about* the passage, so it must not overwrite it.
    target: "detached",
    needsSelection: true,
    referenceWindow: true,
  },
  {
    // HTML 工件：图示/架构图/宣传页 as a self-contained .html deliverable —
    // the one-click entry the plan's 三期 promised (docs/feature/html-artifact-plan.md).
    // Freeform + the `write` tier: the author describes the page, the agent
    // reads the material and proposes it via create_file (L2 approval). It
    // never touches the knowledge base, so it does not carry the tools that
    // would — which on a small model is the difference between the knowledge
    // base getting a budget and getting nothing.
    id: "htmlArtifact",
    labelKey: "ai.tasks.htmlArtifact",
    descKey: "ai.tasks.htmlArtifactDesc",
    instructionKey: "ai.instructions.htmlArtifact",
    tools: "write",
    target: "detached",
    freeform: true,
  },
  {
    id: "custom",
    labelKey: "ai.tasks.customShort",
    tools: "none",
    target: "detached",
    freeform: true,
    agentTaskId: "agent",
  },
  {
    id: "agent",
    labelKey: "ai.tasks.agent",
    // A briefing prefix for the full toolset; the author's ask follows it.
    instructionKey: "ai.instructions.agent",
    tools: "full",
    target: "detached",
    freeform: true,
    // Reached through 自定义's Agent 模式 toggle, not as a segment of its own.
    hidden: true,
  },
];

/**
 * Fallback wording for every context block — deliberately domain-neutral.
 * A pack overrides only what genuinely differs for its own tasks (novel says
 * 全书前情/上一章结尾), and a malformed profile.json still renders a sane
 * prompt. `knowledge` is the uniform knowledge-base name and is not overridden.
 */
export const DEFAULT_SECTION_LABELS: Record<SectionId, string> = {
  knowledge: "知识库",
  additionalKnowledge: "附加知识",
  outline: "大纲/写作方向",
  priorAll: "前文回顾",
  priorRecap: "前情提要",
  prevTail: "上一篇结尾",
  recent: "近期内容",
  selection: "选中内容",
  requirement: "额外要求",
  currentFile: "当前文件",
};

/** The one app-level vocabulary. Uniform across projects — see `TermId`. */
export const DEFAULT_TERMS: Record<TermId, TermLabel> = {
  doc: { zh: "文档", en: "document" },
  group: { zh: "分组", en: "group" },
  kb: { zh: "知识库", en: "Knowledge Base" },
  entry: { zh: "条目", en: "entry", enPlural: "entries" },
  filesHeader: { zh: "DOCUMENTS · 文档", en: "DOCUMENTS" },
  emptyEyebrow: { zh: "新篇 · NEW DOCUMENT", en: "NEW DOCUMENT" },
};

/**
 * The terms in one UI language, plurals included. What components consume —
 * see `useTerms()` in stores/projectStore.
 */
export interface ResolvedTerms {
  doc: string;
  docs: string;
  group: string;
  groups: string;
  kb: string;
  entry: string;
  entries: string;
  filesHeader: string;
  emptyEyebrow: string;
}

/** The app vocabulary in one UI language, plurals included. */
export function appTerms(isZh: boolean): ResolvedTerms {
  const get = (id: TermId): TermLabel => DEFAULT_TERMS[id];
  const one = (id: TermId): string => (isZh ? get(id).zh : get(id).en);
  const many = (id: TermId): string => {
    const term = get(id);
    return isZh ? term.zh : term.enPlural ?? `${term.en}s`;
  };
  return {
    doc: one("doc"),
    docs: many("doc"),
    group: one("group"),
    groups: many("group"),
    kb: one("kb"),
    entry: one("entry"),
    entries: many("entry"),
    filesHeader: one("filesHeader"),
    emptyEyebrow: one("emptyEyebrow"),
  };
}
