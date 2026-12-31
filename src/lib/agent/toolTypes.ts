import type { ToolDefinition } from "../ai/types";
import type { DocFormatPreset } from "../docx/format";
import type { HiddenFacetAccess, LoreEntityAddress, LoreIndex, LoreScope } from "../lore";
import type { ToolCall, ToolResult, WritingFileSnapshot } from "./tools";
import type { LorePlan, PlanDecision, PlanGate } from "./plan";
import type { SceneReader } from "../roleplay/sceneTools";
import type { AgentMemoryStore } from "../roleplay/memoryTools";
import type { ConversationReader } from "../roleplay/conversationTools";
import type { TaskWorkspaceHandle } from "./taskWorkspace";
import type { SplitSink } from "./splitTools";
import type { ReviewSink } from "../consistency/reviewTools";
import type { AiSettingsSnapshot, SubAgentKind } from "./subagentModel";
import type { AgentEvent, ToolProgress } from "./events";
import type { AgentRunResult, AgentRuntimeOptions } from "./runtime";
import type { TaskPreset } from "./presets";
import type { SearchableTools, ToolSearchHandle } from "./toolSearch";
import type { AiConn } from "../ai/conn";
import type {
  EditProposal,
  RewriteProposal,
  AppendProposal,
  InsertProposal,
  CreateProposal,
  MoveProposal,
  DeleteProposal,
  CopyProposal,
} from "./manuscriptProposals";
import type {
  IllustrateProposal,
  PptxProposal,
  DocxProposal,
  XlsxProposal,
  ConvertProposal,
  TranscribeProposal,
} from "./mediaProposals";
import type {
  CommandProposal,
  LoreStepProposal,
  McpProposal,
  McpSettingsProposal,
  GoogleSlidesCreateProposal,
  GoogleSlidesEditProposal,
} from "./operationProposals";
export type {
  ProposalBase,
  EditProposal,
  RewriteProposal,
  AppendProposal,
  InsertProposal,
  CreateProposal,
  MoveProposal,
  DeleteProposal,
  DeleteEntry,
  CopyProposal,
} from "./manuscriptProposals";
export type {
  IllustrateProposal,
  PptxProposal,
  DocxProposal,
  XlsxProposal,
  ConvertProposal,
  TranscribeProposal,
} from "./mediaProposals";
export type {
  CommandProposal,
  LoreStepProposal,
  McpProposal,
  McpSettingsProposal,
  GoogleSlidesCreateProposal,
  GoogleSlidesEditProposal,
} from "./operationProposals";

/**
 * The agent tool registry's types: every proposal kind an approval card can
 * show, the run's `ToolContext`, and the `RegisteredTool` / `ToolId` shape of
 * the table itself. Split out of `registry.ts` (docs/feature/code-structure-plan.md
 * P6) for size; `registry.ts` re-exports all of it, so importers keep
 * `from "./registry"`.
 */

type ToolAccess = "read" | "write-auto" | "write-approval";

export type Proposal =
  | McpProposal
  | McpSettingsProposal
  | GoogleSlidesCreateProposal
  | GoogleSlidesEditProposal
  | EditProposal
  | RewriteProposal
  | AppendProposal
  | InsertProposal
  | CreateProposal
  | MoveProposal
  | DeleteProposal
  | CopyProposal
  | IllustrateProposal
  | PptxProposal
  | DocxProposal
  | XlsxProposal
  | ConvertProposal
  | TranscribeProposal
  | CommandProposal
  | LoreStepProposal;

export type ApprovalDecision =
  | {
      approved: true;
      backupPath?: string | null;
      /**
       * Where the applied change actually landed, when that differs from what
       * was proposed — today only a copy, whose collision auto-numbering picks
       * the final name at apply time. Not `backupPath`: that field's wording
       * is backup-specific in every report that includes it.
       */
      resultPath?: string;
      /**
       * Applied under a standing 本次都批准 grant, so no human read this one.
       * Reported to the model (see writeTools.reportDecision) precisely so it
       * cannot mistake "approved" for "the author checked my work".
       */
      auto?: true;
    }
  | { approved: false; reason?: string };

/**
 * A question the model puts to the author mid-run (the `ask_author` tool).
 * The tool call blocks on the answer — the same contract as an L2 approval,
 * except nothing is applied: the answer itself is the whole outcome.
 */
export interface AskQuestion {
  /** The decision being asked for, one sentence. */
  question: string;
  /** 2–4 mutually exclusive options, rendered as the card's buttons. */
  options: string[];
}

/**
 * What the author did with a question card. `other` exists structurally — the
 * free-text field is part of the card, not one of the model's options — so the
 * model can never switch it off.
 */
export type AskAnswer =
  | { kind: "option"; index: number; text: string }
  | { kind: "other"; text: string }
  /** Only ever produced by rejectAll: the run was stopped with the card open. */
  | { kind: "dismissed" };

/**
 * 重整知识库组织结构的能力（见 `ToolContext.organize`）。
 *
 * `collections` 随上下文带上而不是让工具再去要一次：验证「这个集合存不存在」是每
 * 一次调用的第一步，而模型给的名字有一半会是它自己编的。
 */
export interface LoreOrganizer {
  /** 当前声明的集合，按作者排的顺序。 */
  collections: string[];
  createCollection: (name: string) => Promise<void>;
  /**
   * 改名与删除都改写**成员条目的 frontmatter**（集合的 id 就是它的名字），所以
   * 两者都交回真的动过的那几条地址——调用方拿它回灌运行快照。空数组＝这个集合
   * 一个成员都没有，不是失败。
   */
  renameCollection: (from: string, to: string) => Promise<LoreEntityAddress[]>;
  deleteCollection: (name: string) => Promise<LoreEntityAddress[]>;
  /** 把条目（按 dirPath）归入 / 移出集合；同样交回真的动过的那几条。 */
  file: (dirPaths: string[], add: string[], remove: string[]) => Promise<LoreEntityAddress[]>;
  /** 新建分类，传作者能读的标签，返回真正落成的 id。 */
  createCategory: (label: string) => Promise<string>;
  /**
   * **作者自建**的分类 id。改名和删除只对这些生效：能力包带来的分类属于那个包
   * （去掉它得整包关掉），孤儿文件夹压根没有声明可改。写成 getter，理由同
   * `collections`——同一次运行里刚建的分类，下一句就要能改名。
   */
  userCategories: string[];
  /**
   * 改分类的**标签**。id 就是磁盘上的文件夹名，这里一个字都不碰它，所以没有任何
   * 条目搬家、没有 `[[lore:分类/id]]` 失效、没有置顶要重指——这是分类改名和
   * 「把条目换个分类」代价完全不同的地方。
   */
  renameCategory: (id: string, label: string) => Promise<void>;
  /**
   * 把分类的**声明**从 profile.json 摘掉。磁盘上的文件夹一动不动，所以调用方必须
   * 先确认它是空的：留着成员就等于把一整个分类降级成孤儿（标签退化成文件夹 id），
   * 而那是作者该亲眼看着做的事。
   */
  deleteCategory: (id: string) => Promise<void>;
}

/**
 * How a tool starts a nested agent run. The runtime fills it for every run it
 * starts (`runAgent` itself, and the toolCost seam a sub-run sizes its message
 * ceiling with). `delegate` and `run_pack` take it from here rather than
 * importing `runtime` / `toolCost`, because both of those import this
 * registry — a direct import closes an import cycle through the one table
 * every tool lives in (docs/feature/code-structure-plan.md P2).
 */
export interface SubRunner {
  run: (opts: AgentRuntimeOptions) => Promise<AgentRunResult>;
  messageCeilingForTools: (
    contextSize: number | undefined,
    utilization: number,
    tools: readonly ToolId[],
    residentGroups?: TaskPreset["residentGroups"],
  ) => number;
}

/**
 * Live app state a tool reads at call time — the author's AI settings and the
 * .docx format list — plus the two notices a tool sends the other way.
 * Injected by the store that starts the run (`stores/toolAppState.ts`),
 * because `lib/` never imports `stores/`: each of these used to be an
 * `await import` of a store from inside a tool, which is how aiStore ended up
 * inside the agent subsystem's import cycle
 * (docs/feature/code-structure-plan.md P3). Getters, not values: a tool reads
 * the settings as they are when it runs, the same moment the store read did.
 */
export interface ToolAppState {
  aiSettings: () => AiSettingsSnapshot;
  /** docFormatStore's list and default — what `export_docx` resolves `format_id` against. */
  docFormats: () => { presets: DocFormatPreset[]; defaultId: string };
  /** Park a format read from a .docx in this session's list (docFormatStore.addImitated). */
  addImitatedFormat: (preset: DocFormatPreset) => void;
  /**
   * `manage_category`'s `describe` just wrote `lore/<id>/index.md`. The
   * category note is not on `LoreIndex`, so no rescan carries it; this is how
   * the wall's cached summary line learns to re-read (loreStore.categoryNotes).
   */
  categoryNoteWritten: (categoryId: string) => void;
}

/** Everything an executor may need about the running project. */
export interface ToolContext {
  projectPath: string;
  loreIndex: LoreIndex;
  /** Keep the comparison's focused manuscript stable across later tool calls. */
  writingFileSnapshot?: WritingFileSnapshot;
  /**
   * {@link ToolAppState}. Absent on surfaces whose presets carry none of the
   * tools that read it (lore modals, the splitter); a tool reached without it
   * says so instead of guessing.
   */
  appState?: ToolAppState;
  /**
   * Nested runs ({@link SubRunner}). Set by `runAgent` on the context it hands
   * its tools, so every caller gets it without passing it; absent only when a
   * tool is executed outside a run (tests), where the tools that need it fail
   * with a message instead of reaching for the runtime.
   */
  subRun?: SubRunner;
  /**
   * 作者当前设定的**取材范围**：一个集合名，或 null / 缺席＝不设围栏
   * （见 lib/lore/collections）。
   *
   * 这里存的是范围本身而不是一份过滤过的索引，因为围栏挡的是**自动发现**，不是
   * 访问：`list_lore_entities` 按它收窄并如实说明挡掉了多少，而
   * `findEntityByName` 一路不设防——作者点名要改范围外的某一条时，运行不该假装
   * 那条不存在。同一条规则在注入侧的样子是 `selectLore` 里 pin 豁免围栏。
   *
   * 顺带也是新建条目的归属：范围生效时 `create_lore_entity` 把新条目直接归进范围里
   * 的实集合，否则模型刚建好的东西立刻从它自己看得见的那份清单里消失。
   */
  loreScope?: LoreScope;
  /**
   * 重整知识库的能力：建/改名/删集合、把条目归入或移出、新建分类。
   *
   * 是一个**能力对象**而不是三个回调，因为它们要么一起有要么一起没有——缺席意味着
   * 「当前 surface 不能重整知识库」，工具据此直接说明而不是静默无操作。
   *
   * 方法体都薄薄地转交给 projectStore 已有的那四条路径（UI 走的也是它们），而不是
   * 在 agent 层重写一遍：集合改名要改写所有成员的 frontmatter、删除要解除归属、
   * 新建分类要落盘 profile.json 并 scaffold 目录——同一件事有两份实现，迟早会有
   * 一份忘了做其中一步。
   */
  organize?: LoreOrganizer;
  /** Whether the active model accepts image inputs (controls lore gallery payloads). */
  multimodal: boolean;
  /**
   * Whether a usable vision subagent reads pictures for this run — from
   * `routeTools`, which is also what stripped `read_image` / `read_lore_image`
   * from the toolset.
   *
   * Read tools use it to keep a *listing* honest about who can open what it
   * lists. `multimodal` alone cannot: with vision live it is the wrong model's
   * property — a text-only main model behind a multimodal vision subagent said
   * "text descriptions only", and the run then never asked for the picture the
   * author had switched a subagent on to read.
   */
  visionDelegate?: boolean;
  /**
   * Whether the search subagent this run delegates to can open a web page
   * itself (its model declares `web_extractor`) — from `routeTools`, like
   * `visionDelegate`. Read when the definitions are handed out: `delegate`'s
   * description offers "read this URL" only when it is true, so the main model
   * (whose own server tools routing withheld) knows where a link goes.
   */
  searchReadsPages?: boolean;
  /**
   * The tools this run may actually call — filled in by `executeRegisteredTool`
   * from its own `allowed` list, never by callers. Read-side handlers use it to
   * keep their result trailers honest: `read_lore_entity`'s gutter note names
   * `rewrite_lore_lines` only when the running toolset holds it, because on the
   * eight presets that don't, a note advertising the tool steers the model into
   * an unknown-tool round (and on the assist preset the tool is deferred — it
   * genuinely isn't callable until a plan loads its group).
   */
  allowedTools?: readonly ToolId[];
  /**
   * Called after a write-auto tool changed lore on disk: rescan loreStore so
   * the UI reflects the agent's edit immediately, and **return the fresh
   * index** so the run's snapshot can be brought back in line with it (see
   * `writeTools.syncLore`).
   *
   * The return value is the whole point. `ctx.loreIndex` is captured once at
   * run start, so without it a tool that creates an entity leaves every later
   * call in the same run unable to resolve it — while the result text tells
   * the model the index was refreshed, and the model goes and creates it twice.
   *
   * Optional only because the read-only presets legitimately have no lore to
   * write (see `presets.ts`). Any context whose preset carries a lore *write*
   * tool must supply it.
   *
   * `changed` names the entities a write stayed inside of — a body edit, a
   * facet, a gallery picture, or the N entries one filing call re-tagged — so
   * the surface can re-read those folders alone (`loreStore.refreshEntities`)
   * instead of walking the whole knowledge base, which is what a full rescan
   * costs after *every* write call. Omitted when the write changed what
   * entities exist or where (create / move / delete / pack runs): those need
   * the walk. A surface may ignore the hint and rescan.
   */
  onLoreChanged?: (
    changed?: LoreEntityAddress | LoreEntityAddress[],
  ) => LoreIndex | void | Promise<LoreIndex | void>;
  /** Same, for story-memory writes (memoryStore refresh). */
  onMemoryChanged?: () => void;
  /**
   * L2 approval channel: propose_edit blocks on this until the author approves
   * (the resolver applies the edit before resolving) or rejects. Absent when
   * the surface can't render an approval card — the tool then errors.
   */
  requestApproval?: (
    proposal: Proposal,
    /**
     * Where to report the wait *after* the author approves, for the kinds whose
     * apply is the slow part — a picture polls for minutes (`lib/image`), and
     * by then this tool is parked inside the promise below with no other way to
     * say anything. Pass `ctx.onProgress` and the store calls it while it works
     * (agentStore.settleApproval); the row it advances is this call's own,
     * because it is this call's own callback.
     */
    onApplyProgress?: (p: ToolProgress) => void,
  ) => Promise<ApprovalDecision>;
  /**
   * Plan-approval channel, same blocking contract, for propose_lore_plan.
   * Absent (or `lorePlan` absent) means the surface can't gate lore changes,
   * and the lore write tools refuse rather than write ungated.
   */
  requestPlanApproval?: (plan: LorePlan) => Promise<PlanDecision>;
  /** This run's approved-plan record — see lib/agent/plan.ts. */
  lorePlan?: PlanGate;
  /**
   * 提问通道：`ask_author` 阻塞在这里，直到作者点了一个选项或自由作答——契约
   * 与 `requestApproval` 相同。缺席意味着当前 surface 渲染不了提问卡；路由
   * （routing.ts 的 `askAuthor`）应保证那样的 surface 根本拿不到这个工具，
   * handler 里的报错只是兜底。
   */
  askAuthor?: (q: AskQuestion) => Promise<AskAnswer>;
  /**
   * Collector for a facet-split run (lib/agent/splitTools). Nothing is written
   * to disk — the modal reviews the sink and the author's Apply does the
   * writing. Absent means this surface isn't a split, and the split_* tools
   * refuse rather than dropping the model's work on the floor.
   */
  splitSink?: SplitSink;
  /**
   * Collector for a 一致性检查 window (lib/consistency/reviewTools). Same
   * contract as `splitSink`: nothing on disk, the panel reads the sink live.
   * Absent means this surface is not a check, and report_* refuse.
   */
  reviewSink?: ReviewSink;
  /** Active on-disk task workspace (.ai-writer/tasks/<taskId>/). */
  taskWorkspace?: TaskWorkspaceHandle;
  /**
   * Abort signal for this run. Tools that launch nested runs (delegate) must
   * share it so cancelling the parent run cancels all child work.
   */
  signal?: AbortSignal;
  /**
   * Forward events from nested child agents into the parent's execution log.
   */
  onNestedEvent?: (event: AgentEvent) => void;
  /**
   * Report how far along this call is, for tools that take minutes.
   *
   * The runtime re-emits its own running step with the progress attached, so
   * the tool never has to reconstruct the step's identity (round, call id,
   * arguments) — getting any of those wrong would print a second row instead of
   * advancing the first. Call it as often as there is something new to say; the
   * log replaces in place.
   */
  onProgress?: (progress: ToolProgress) => void;
  /**
   * The run's handle for loading the `file_ops` / `image` groups on request —
   * injected by `runAgent` when the run has any of them, absent otherwise.
   */
  toolSearch?: ToolSearchHandle;
  /**
   * Resolver for child agent connections. Injected by the caller from aiStore,
   * avoiding reverse dependencies from lib/agent into stores.
   *
   * Typed on the full `SubAgentKind` rather than `DelegateKind`: the writer is
   * resolved through here too (lib/agent/handoff), and it is deliberately not a
   * delegate. `delegate` still validates its own argument against
   * `DELEGATE_KINDS` before calling, so widening the resolver does not widen
   * what that tool can dispatch to.
   */
  resolveSubAgent?: (kind: SubAgentKind) => Promise<AiConn | { error: string }>;
  /**
   * The connection this run itself is on — what `run_pack` dispatches its
   * sub-run with. Injected by the caller that resolved the conn, because the
   * runtime only ever sees the flattened `ConnOptions` and cannot rebuild the
   * `Model`/`Provider` rows a nested run's accounting needs.
   *
   * A separate field from `resolveSubAgent` on purpose: a pack runs the
   * *parent's own model* (tool-pack-plan D1 — its point is a narrower toolset,
   * not a different binding), so routing it through the subagent resolver
   * would invent a kind that isn't one. Absent = this surface cannot run
   * packs, and `run_pack` says so instead of failing downstream.
   */
  selfConn?: AiConn;
  /**
   * The author's context-utilization setting, for sizing a pack sub-run's own
   * message ceiling. Injected (appStore state) because lib cannot read stores;
   * a pack falls back to `CONTEXT_UTILIZATION_DEFAULT` when absent.
   */
  contextUtilization?: number;
  /**
   * A narrator's window onto the other roleplay scenes. **Reaches only
   * transcript.md / summary.md** — another agent's wire history has no path
   * here, which is what makes the isolation structural rather than a promise
   * in a prompt (docs/feature/roleplay/01-overview.md, invariant 3).
   *
   * Absent means this surface is not a narrator, and the scene tools say so
   * rather than quietly returning nothing.
   */
  scenes?: SceneReader;
  /**
   * 本 agent **自己这一场**的对话记录（`transcript.md`）。只读。
   *
   * 和 `scenes` 的区别是作用域，不是权限：这里没有 agent id 可传，通道由调用方
   * 绑死在本次运行的那个 agent 上。所以给一个扮演 agent 装上它，不会让它多看见
   * 任何别人的东西——不变量三仍然是结构性的。
   *
   * 缺席意味着当前 surface 不是扮演面板，工具直接说明而不是静默返回空。
   */
  conversation?: ConversationReader;
  /**
   * 本 agent 的私有长期记忆（约定 / 待办 / 事件 / 关系）。
   *
   * 与 `scenes` 相反，这是**可写**的，而且是 L1：写进去不过审批卡。安全阀在
   * lib/roleplay/memory 的三条规则——只增改不删、写前备份、没有整篇重写的工具
   * ——所以一次坏调用的爆炸半径是一条记录。
   *
   * 缺席意味着当前 surface 不是扮演面板，记忆工具直接说明而不是静默无操作。
   */
  agentMemory?: AgentMemoryStore;
  /** Structural isolation policy for roleplay characters (omitted outside character roleplay). */
  hiddenFacetAccess?: HiddenFacetAccess;
}

/**
 * A set of tools that is **not sent until the run has earned it**.
 *
 * The schemas ride on every round, so a tool the model cannot legally call yet
 * is pure cost — and `lore_write` is exactly that: `plan.ts` refuses every one
 * of these until the author has approved a plan, so before that moment they can
 * only ever come back as an error telling the model to call `propose_lore_plan`
 * first. Withholding the definitions changes nothing about what the model can
 * do; it only stops the run paying for nine schemas it cannot use.
 *
 * `file_ops` and `image` are the other kind: no gate, just rarely needed. The
 * model loads those itself through `search_tools` (see ./toolSearch, and
 * agent-tool-context-lld.md §6 for why that indirection was reopened).
 *
 * A tool with no group is resident — the default, and what every tool was
 * before this existed.
 */
export type ToolGroup = "lore_write" | "lore_organize" | "file_ops" | "image";

/** What a `describe` may depend on besides the machine: the run's own shape. */
export interface DescribeContext {
  /** The searchable groups this run carries — see ./toolSearch. */
  searchable: SearchableTools;
  /** `ToolContext.searchReadsPages` for this run — `delegate`'s description reads it. */
  searchReadsPages: boolean;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  /**
   * A description computed when the definitions are handed out, replacing
   * `definition.function.description`. For tools whose right wording depends
   * on the machine or the run: `run_command` names the shell it will actually
   * run in, `delegate` offers page reading only when the search subagent can
   * do it — neither is knowable at import. Same reason `profileCategoryParams`
   * exists — this registry is a module constant, the world is not.
   */
  describe?: (ctx: DescribeContext) => string;
  access: ToolAccess;
  execute: (call: ToolCall, ctx: ToolContext) => Promise<ToolResult>;
  /** Deferred group this tool belongs to; absent = resident. See {@link ToolGroup}. */
  group?: ToolGroup;
  /**
   * This tool touches nothing on disk, so it works with no folder open.
   *
   * The default — absent — is the fence: `executeRegisteredTool` refuses every
   * other tool when `ctx.projectPath` is empty, the same rule the icon rail
   * applies to the knowledge base and the library (`appStore.viewNeedsProject`).
   * Containment is a prefix test and *every* absolute path is inside the empty
   * prefix, so a run without a root doesn't fail closed on its own — it fails
   * open, onto the whole disk (`readProjectImage` found this first).
   *
   * A new tool that forgets the flag is refused, which is the safe direction.
   * Only the split collector carries it, and only because it writes to an
   * in-memory sink — see splitTools.ts, and `lore/splitter.ts`, which is the
   * one caller that deliberately runs the loop with no project at all.
   */
  projectFree?: true;
  /**
   * Parameter names whose `enum` must be filled in from the *active profile's*
   * lore categories when the definition is handed to the model.
   *
   * The categories are profile-defined (lib/profile), but this registry is a
   * module-level constant evaluated once at import — baking the list in here
   * would freeze it to whichever profile loaded first and then offer a TTRPG
   * author "characters"/"world". `getToolDefinitions` patches it per call
   * instead. See `withProfileCategories`.
   */
  profileCategoryParams?: readonly string[];
}

export type ToolId =
  | "discover_mcp_tools"
  | "call_mcp_tool"
  | "manage_mcp_settings"
  | "google_slides_read"
  | "google_slides_create"
  | "google_slides_edit"
  | "list_lore_entities"
  | "read_lore_entity"
  | "read_lore_image"
  | "read_image"
  | "list_files"
  | "read_file"
  | "read_slides"
  | "read_document"
  | "inspect_html"
  | "search_text"
  | "read_memory"
  | "read_workflow"
  | "ask_author"
  | "propose_lore_plan"
  | "create_lore_entity"
  | "create_lore_facet"
  | "update_lore_file"
  | "update_lore_meta"
  | "append_lore_file"
  | "edit_lore_file"
  | "rewrite_lore_lines"
  | "update_facet_meta"
  | "delete_lore_file"
  | "add_lore_image"
  | "update_lore_image"
  | "delete_lore_image"
  | "manage_collection"
  | "file_lore_entries"
  | "manage_category"
  | "set_lore_avatar"
  | "copy_lore_file"
  | "move_lore_entity"
  | "delete_lore_entity"
  | "update_memory"
  | "split_core"
  | "split_facet"
  | "report_issue"
  | "report_pass"
  | "propose_edit"
  | "rewrite_document"
  | "rewrite_lines"
  | "insert_lines"
  | "append_file"
  | "create_chapter"
  | "create_file"
  | "create_directory"
  | "move_chapter"
  | "copy_file"
  | "delete_chapter"
  | "delete_directory"
  | "export_pptx"
  | "export_docx"
  | "export_xlsx"
  | "convert_document"
  | "read_doc_format"
  | "generate_image"
  | "edit_image"
  | "redraw_lore_image"
  | "task_plan"
  | "task_progress"
  | "write_note"
  | "read_note"
  | "list_notes"
  | "list_scenes"
  | "read_scene"
  | "search_scenes"
  | "read_scene_summary"
  | "read_scene_memory"
  | "search_conversation"
  | "read_conversation"
  | "remember"
  | "revise_memory"
  | "recall"
  | "delegate"
  | "run_pack"
  | "translate"
  | "transcribe_audio"
  | "run_command"
  | "search_tools";
