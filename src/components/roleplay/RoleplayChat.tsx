/**
 * 一个 agent 的对话区（设计稿 04a 屏 1a / 1b / 1e / 1h）。
 *
 * 稿面而不是聊天：一栏 640px 居中、与编辑器正文同宽，作者的回合只用一条 2px
 * 赭石左规 + 一个小号名标区分，角色的回合直接落在纸上。没有气泡、没有左右
 * 分栏、没有小尾巴——理由写在设计稿 1c：气泡把每条消息切成独立单元，而剧本
 * 要的是连续的稿面。
 *
 * 输入框的实时着色只改**颜色**，不改字号、字重、字形。设计稿给四种标记各配了
 * 字号（16/18/15/12）和斜体，那是**稿面**的排版；输入框是一个 textarea 上面
 * 盖一层镜像 div，任何度量差异都会让光标和字错位。所以这里只换色——「边打边
 * 变」要传达的是「标记生效了」，而颜色足以传达它。中文输入法组字期间镜像层
 * 让位给原生文本，否则作者会对着一片透明打字。
 */

import { resolveLorePins } from "../../lib/lore/resolvePins";
import { facetKey } from "../../lib/context/loreSelect";
import { isSamePath, baseName, pathKey } from "../../lib/paths";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { useIsPresent } from "motion/react";
import {
  ArrowUp, ChevronDown, ChevronRight, CornerUpLeft, Feather, FileText, History, Image as ImageIcon,
  Layers, NotebookPen, PanelRightClose, PanelRightOpen, RotateCw, SlidersHorizontal, Undo2, Upload, UserRound, X,
} from "lucide-react";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { roleplayComposerOf, useComposerStore } from "../../stores/composerStore";
import { useLoreStore } from "../../stores/loreStore";
import { listArchives, loadPersonaCard, type ArchivedScene } from "../../lib/roleplay/store";
import { currentSceneNo } from "../../lib/roleplay/scene";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { ModelSelector } from "../ai/ModelSelector";
import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { providerFor } from "../../lib/ai/routes";
import { usePlannedLimits } from "../ai/usePlannedLimits";
import { AgentLog } from "../ai/AgentLog";
import type { AgentEvent } from "../../lib/agent/events";
import { foldBoundary } from "../../lib/agent/transcriptFold";
import { ApprovalCard } from "../ai/ApprovalCard";
import { RoundLimitCard } from "../ai/RoundLimitCard";
import { TruncationCard } from "../ai/TruncationCard";
import { useAgentStore } from "../../stores/agentStore";
import { useAiStore } from "../../stores/aiStore";
import { readPref, writePref } from "../../lib/prefs";
import { useAppStore, LORE_BUDGET_MAX, LORE_BUDGET_OPTIONS } from "../../stores/appStore";
import {
  computeContextBreakdown, computePreflightBreakdown,
} from "../../lib/agent/contextBreakdown";
import { plannedToolTokens } from "../../lib/agent/toolCost";
import { effectiveInputCeiling, inputCeilingFor } from "../../lib/context/budget";
import { presetFor, subAgentsFor } from "../../lib/roleplay/presets";
import { residentCoreDirs } from "../../lib/roleplay/context";
import {
  countLiveFacetOverrides, effectiveKnowledge, grantConfidantInKnowledge, removeStalePathFromKnowledge,
  residentPathsForAgent, resolveCharacterKnowledge,
} from "../../lib/roleplay/knowledge";
import { recalledNames, type TurnContextTrace } from "../../lib/roleplay/trace";
import { TraceBody, TraceToggle } from "./TurnTrace";
import trace_ from "./TurnTrace.module.css";
import {
  chainCanSeeImages, withSessionOverrides, type SubAgentKind,
} from "../../lib/agent/subagentModel";
import { MAX_IMAGE_BYTES } from "../../lib/fs/images";
import { downscaleNote, imageForModel } from "../../lib/image/normalize";
import { attachedKey } from "../../lib/lore/aiTask";
import { cardsForSurface } from "../../lib/agent/approvalRouting";
import { ScriptText } from "./ScriptText";
import { ArchiveViewer } from "./ArchiveViewer";
import { CapabilityMenu } from "../ai/CapabilityMenu";
import { ContextRing } from "../ai/ContextRing";
import { SnippetPicker } from "../ai/SnippetPicker";
import { useSnippetSave } from "../ai/SnippetSaveMenu";
import { useAiTaskStore } from "../../stores/aiTaskStore";
import { MemoryPanel } from "./MemoryPanel";
import {
  MentionPicker, mentionKey, mentionKeyDown,
  selectionOf, useKeptSelection, useMentionReads, useMentionSearch, useMentionState, useOwnDraft, type MentionItem,
} from "../common/MentionPicker";
import { useImeGuard, imeOwnsKey, type CompositionState } from "../../lib/ime";
import { hasOpenModal } from "../common/ModalShell";
import { useImageDataUrl, useImageThumbnails } from "../lore/useImageDataUrl";
import { useDropAttachments } from "../ai/useDropAttachments";
import { useNarrow } from "../common/useNarrow";
import { avatarGlyph } from "../../lib/roleplay/model";
import { applyLineKind, classifySegment, type ScriptSegmentKind } from "../../lib/roleplay/markup";
import { projectFilesFromTree } from "../../lib/fs/images";
import { readFile } from "../../lib/fs/fileio";
import type { AttachedItem } from "../../lib/lore/aiTask";
import type {
  AuthorPersona, MemoryRecord, RoleplayAgent, SceneTurn,
} from "../../lib/roleplay/model";
import styles from "./RoleplayChat.module.css";

/** 一个稳定的空数组：会话还没建起来时给它，省得每帧换一个新引用。 */
const EMPTY_SUBS: SubAgentKind[] = [];

/**
 * 图例的四项。收起的一行和展开的卡片读**同一份**——它们是同一组按钮的两种
 * 密度，拆成两份数组只会在下次改文案时悄悄分岔。
 */
const SYNTAX_ITEMS: {
  kind: ScriptSegmentKind;
  style: "syntaxAction" | "syntaxSpeech" | "syntaxScene" | "syntaxMeta";
  /** 收起态：标记直接包着类型名。裸文本没有标记可包，两头都是空串。 */
  open: string;
  close: string;
  /** 展开态左列的符号；裸文本那项是空串，渲染时换成本地化的「裸文本」。 */
  mark: string;
  nameKey: string;
  name: string;
  example: string;
}[] = [
  { kind: "action", style: "syntaxAction", open: "*", close: "*", mark: "*…*", nameKey: "roleplay.syntax.action", name: "动作", example: "*他没有回头。*" },
  { kind: "speech", style: "syntaxSpeech", open: "「", close: "」", mark: "「…」", nameKey: "roleplay.syntax.speech", name: "台词", example: "「你还在等？」" },
  { kind: "scene", style: "syntaxScene", open: "", close: "", mark: "", nameKey: "roleplay.syntax.scene", name: "场景", example: "屋里没有点灯。" },
  { kind: "meta", style: "syntaxMeta", open: "[", close: "]", mark: "[…]", nameKey: "roleplay.syntax.meta", name: "元指令", example: "[让他更冷一点]" },
];

const MIRROR_CLASS: Record<string, string> = {
  action: styles.mirrorAction,
  speech: styles.mirrorSpeech,
  scene: styles.mirrorScene,
  meta: styles.mirrorMeta,
};

/**
 * 输入框镜像层。**逐行**着色，空行原样保留——丢一行光标就往上跳一行。
 * 只换颜色：字号、字重、字形一律与 textarea 相同，任何度量差异都会让光标
 * 和字错开。
 */
function ComposerMirror({ text, innerRef }: {
  text: string;
  /** 必须挂在 `.mirror` 自己身上：滚动同步设的是**它**的 scrollTop。 */
  innerRef: React.Ref<HTMLDivElement>;
}) {
  return (
    <div ref={innerRef} className={styles.mirror} aria-hidden>
      {text.split(/\r?\n/).map((line, i) => {
        const seg = classifySegment(line, { requireClosed: true });
        return (
          <div key={i} className={seg ? MIRROR_CLASS[seg.kind] : styles.mirrorScene}>
            {line || "\u200b"}
          </div>
        );
      })}
    </div>
  );
}

/**
 * 回复末尾那两本账：取材条 + 执行日志。
 *
 * 并排一行、都用三角，是因为它们是同一类东西——**事件用箭头，账目用三角**
 * （设计稿 04c · 1a）。「← 想起了」「→ 记下了」是这一轮发生的事，方向就是它们
 * 和这一轮的关系；这两条不是事件，是事后可以查的账。
 *
 * 取材条**恒在**（哪怕这一轮零命中，甚至没有记录），执行日志只在有步骤时出现：
 * 「这一轮什么都没命中」是一句有价值的话，而「这一轮没调工具」不是。
 */
function TurnLedger({
  trace, log, boundPaths, traceOpen, onToggleTrace, onRaiseBudget, onOpenArea,
  onUnbind, onEditBindings, onGrantConfidant, onRetry,
}: {
  trace: TurnContextTrace | undefined;
  log: AgentEvent[] | undefined;
  boundPaths: readonly string[];
  traceOpen: boolean;
  onToggleTrace: () => void;
  onRaiseBudget: () => void;
  onOpenArea: () => void;
  onUnbind: (path: string) => void;
  onEditBindings: () => void;
  onGrantConfidant?: (dirPath: string, facetFile: string) => void;
  onRetry?: () => void;
}) {
  const hasTrace = Boolean(
    log?.some(
      (e) =>
        e.kind === "tool-step" ||
        e.kind === "reasoning" ||
        e.kind === "context-compacted" ||
        e.kind === "output-truncated" ||
        e.kind === "model-group-attempt" ||
        e.kind === "run-done" ||
        e.kind === "run-error",
    ),
  );
  return (
    <div className={`${styles.logLine} ${trace_.ledger}`}>
      <div className={styles.ledgerRow}>
        <TraceToggle trace={trace} open={traceOpen} onToggle={onToggleTrace} />
      </div>
      {traceOpen && trace && (
        <TraceBody
          trace={trace}
          boundPaths={boundPaths}
          onRaiseBudget={onRaiseBudget}
          onOpenArea={onOpenArea}
          onUnbind={onUnbind}
          onEditBindings={onEditBindings}
          onGrantConfidant={onGrantConfidant}
        />
      )}
      {hasTrace && log && (
        <div className={styles.logBody}>
          <AgentLog log={log} isRunning={false} compact onRetry={onRetry} />
        </div>
      )}
    </div>
  );
}

function TurnBlock({ turn, ledger, memories, recalled, avatarUrl, isNarrator, onOpenArea, onRewind, confirm, doomed }: {
  turn: SceneTurn;
  /** 回复末尾那两本可以查的账：取材条 + 执行日志（设计稿 04c · 1a）。 */
  ledger?: React.ReactNode;
  /** 这一轮里角色记下的东西。作者手加的 `turn: 0`，永远不会落在这里。 */
  memories?: MemoryRecord[];
  /** 这一轮从记忆区里想起来的东西。 */
  recalled?: { name: string; dirPath: string }[];
  avatarUrl?: string | null;
  isNarrator?: boolean;
  onOpenArea?: () => void;
  /** 只有作者轮、且不是最后一轮时给——回到最后一轮等于什么也没撤销。 */
  onRewind?: () => void;
  /** 回退确认条。**长在被选中的那一句下面**，不在稿面底部——见下方注释。 */
  confirm?: React.ReactNode;
  /** 这一轮会被那次回退一起撤销：调淡，让「和它之后的 N 条」是看得见的。 */
  doomed?: boolean;
}) {
  const { t } = useTranslation();
  if (turn.speaker === "author") {
    return (
      <div
        className={`${styles.authorTurn} ${doomed ? styles.turnDoomed : ""}`}
        id={`rp-turn-${turn.index}`}
      >
        <div className={styles.authorLabel}>
          <UserRound size={12} strokeWidth={1.8} />
          <span>{t("roleplay.me", { defaultValue: "我" })}</span>
          {turn.speakerName && <span className={styles.personaName}>{turn.speakerName}</span>}
          {/* 悬停才出现：它是一个撤销动作，不该在稿面上一直举着手。 */}
          {onRewind && (
            <button type="button" className={styles.rewindBtn} onClick={onRewind}>
              <Undo2 size={11} strokeWidth={1.8} />
              <span>{t("roleplay.rewind.here", { defaultValue: "回到这里重说" })}</span>
            </button>
          )}
        </div>
        <ScriptText text={turn.text} />
        {confirm}
      </div>
    );
  }
  const dim = doomed ? ` ${styles.turnDoomed}` : "";
  return (
    <>
      {/* 「想起了…」在回复**之前**，用**向左**的箭头——它是这一轮的输入，不是
          结果。「记下了…」在回复之后用向右的箭头。**方向就是它和这一轮的关系。** */}
      {recalled && recalled.length > 0 && (
        <div className={styles.recallTrace + dim}>
          <CornerUpLeft size={12} strokeWidth={1.8} className={styles.traceIcon} aria-hidden />
          {recalled.length === 1 ? (
            <span>
              {t("roleplay.recall.one", { defaultValue: "想起了" })}
              <button
                type="button"
                className={styles.traceName}
                onClick={onOpenArea}
              >
                {recalled[0].name}
              </button>
            </span>
          ) : (
            <button type="button" className={styles.traceName} onClick={onOpenArea}>
              {t("roleplay.recall.many", {
                n: recalled.length, defaultValue: `想起了 ${recalled.length} 条旧事`,
              })}
            </button>
          )}
        </div>
      )}
      <div
        className={`${styles.agentTurn} ${isNarrator ? styles.narratorTurn : styles.characterTurn}${dim}`}
        id={`rp-turn-${turn.index}`}
      >
        <div className={styles.agentHead}>
          {isNarrator ? (
            <Feather size={14} strokeWidth={1.8} className={styles.narratorIcon} aria-hidden />
          ) : (
            <span className={styles.turnAvatar} aria-hidden>
              {avatarUrl ? <img src={avatarUrl} alt="" /> : avatarGlyph(turn.speakerName)}
            </span>
          )}
          <div className={styles.agentLabel}>{turn.speakerName}</div>
        </div>
        <ScriptText text={turn.text} />
      </div>
      {/* 很轻的一道痕迹：不能像系统通知那样打断阅读，但也不能轻到看不见——
          作者需要知道角色**真的**记住了，这是建立信任的地方。 */}
      {memories?.map((m) => (
        <div key={m.id} className={styles.memoryTrace + dim}>
          <NotebookPen size={12} strokeWidth={1.8} className={styles.traceIcon} aria-hidden />
          {t("roleplay.memory.recorded", { title: m.title, defaultValue: `记下了：${m.title}` })}
        </div>
      ))}
      {ledger}
    </>
  );
}

export function RoleplayChat({ agent, jumpRef, onEdit }: {
  agent: RoleplayAgent;
  jumpRef?: MutableRefObject<((turn: number) => void) | null>;
  onEdit: (jumpToTurn: (turn: number) => void, initialPage?: "notebook" | "bindings" | "settings", animateEntry?: boolean) => void;
}) {
  const { t } = useTranslation();
  // 字段级订阅，且只订阅**自己**的会话：最多三个 agent 并发生成，整库订阅
  // 意味着别人的每个流式落库都在重渲染这个稿面。
  const session = useRoleplayStore((s) => s.sessions[agent.id]);
  const globalAuthorPersona = useRoleplayStore((s) => s.authorPersona);
  const isRunning = useRoleplayStore((s) => s.running.includes(agent.id));
  const queuePos = useRoleplayStore((s) => s.queue.findIndex((j) => j.agentId === agent.id));
  const isStale = useRoleplayStore((s) => !!s.stale[agent.id]);
  const send = useRoleplayStore((s) => s.send);
  const stop = useRoleplayStore((s) => s.stop);
  const retry = useRoleplayStore((s) => s.retry);
  const rewind = useRoleplayStore((s) => s.rewind);
  const dequeue = useRoleplayStore((s) => s.dequeue);
  const updateAgent = useRoleplayStore((s) => s.updateAgent);
  const promote = useRoleplayStore((s) => s.promote);
  const toggleSubAgent = useRoleplayStore((s) => s.toggleSubAgent);
  const refreshBinding = useRoleplayStore((s) => s.refreshBinding);
  const compacting = useRoleplayStore((s) => s.compacting.includes(agent.id));
  const compactNow = useRoleplayStore((s) => s.compactNow);
  const setAgentModel = useRoleplayStore((s) => s.setAgentModel);

  // 输入框和附件住在 composerStore 而不是 useState：AI 抽屉一收起整个稿面就
  // 卸载，未发出的那半段话不能跟着死掉（对话助手同一条规则）。按 agent id
  // 分槽——这个组件按 agent 重挂，写给甲的一句话不能出现在乙的框里。
  const draft = useComposerStore((s) => roleplayComposerOf(s, agent.id).draft);
  const refs = useComposerStore((s) => roleplayComposerOf(s, agent.id).refs);
  const setRoleplayDraft = useComposerStore((s) => s.setRoleplayDraft);
  const setRoleplayRefs = useComposerStore((s) => s.setRoleplayRefs);
  const clearRoleplayComposer = useComposerStore((s) => s.clearRoleplayComposer);
  // 这个组件按 agent 重挂（RoleplayPanel 的 `key={active.id}`），提名状态和草稿
  // 一样只属于这一位。
  const mention = useMentionState();
  // 读文件期间切走角色再切回，旧实例读完照样把 `@[名字]` 落进这份草稿——那不是
  // 这个实例写的。自己的每次写入都经 `ownDraft`，别人的就认得出来，开着的提名和等着读完
  // 的 claim 跟着改动段平移（对话助手同一个 hook）。
  const ownDraft = useOwnDraft(draft, () => roleplayComposerOf(useComposerStore.getState(), agent.id).draft, mention);
  // `caret`：写完之后光标在哪（调用方知道时给）——插入的字与邻字重复时，靠它
  // 判断插在等着的 claim 前面还是后面（见 moveClaims）。
  const setDraft = useCallback(
    (update: string | ((prev: string) => string), caret?: number) =>
      ownDraft(() => setRoleplayDraft(agent.id, update), { caret }),
    [agent.id, setRoleplayDraft, ownDraft],
  );
  // 选中之后落字这一次：`accept` 已经自己平移了其余等着的 claim，不再平移一遍。
  const landDraft = useCallback(
    (update: (prev: string) => string) => ownDraft(() => setRoleplayDraft(agent.id, update), { landing: true }),
    [agent.id, setRoleplayDraft, ownDraft],
  );
  const clearComposer = useCallback(
    () => ownDraft(() => clearRoleplayComposer(agent.id)),
    [agent.id, clearRoleplayComposer, ownDraft],
  );
  const setRefs = useCallback(
    (update: AttachedItem[] | ((prev: AttachedItem[]) => AttachedItem[])) => setRoleplayRefs(agent.id, update),
    [agent.id, setRoleplayRefs],
  );
  const [composing, setComposing] = useState(false);
  // 第一次进来默认展开：折起来之后它只剩四个符号，不认识的人不会去点「展开」。
  // 作者亲手收起过一次就记住，此后一直折着。
  const [showSyntax, setShowSyntax] = useState(() => readPref("app:roleplaySyntaxSeen") !== "1");
  const [showBindings, setShowBindings] = useState(false);
  const bindTriggerRef = useRef<HTMLButtonElement>(null);
  const bindPopoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showBindings) return;
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!bindPopoverRef.current?.contains(target) && !bindTriggerRef.current?.contains(target)) {
        setShowBindings(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const app = useAppStore.getState();
      if (hasOpenModal() || app.showCommandPalette || app.showSettings) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      e.preventDefault();
      e.stopPropagation();
      setShowBindings(false);
      bindTriggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [showBindings]);
  const [openTrace, setOpenTrace] = useState<number | null>(null);
  /** 被拒的附件（太大 / 读不到）。下一次挑选会清掉它。 */
  const [refError, setRefError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [showMemory, setShowMemory] = useState(false);
  // 封存的旧场次。挂在对话区而不是 store 里：它只在作者往上看的时候才有意义，
  // 而每次切 agent 重读一次目录比让 store 多背一份状态便宜。
  const [archives, setArchives] = useState<ArchivedScene[]>([]);
  // 「第 N 场」＝**最大编号 + 1**，不是归档数 + 1（同 AgentComposer 的注释）：
  // 记忆里写的场号走 `peekNextArchiveNo`，稿面必须说同一个数。
  const sceneNo = currentSceneNo(archives.map((a) => a.no));
  const [showArchive, setShowArchive] = useState(false);
  const [recapFolded, setRecapFolded] = useState(false);
  /** 待确认的回退目标轮号。回退会撤销记录，所以要问一次。 */
  const [rewindTo, setRewindTo] = useState<number | null>(null);
  const rewindBarRef = useRef<HTMLDivElement>(null);
  /**
   * 作者主动摘掉了这次的选区。
   *
   * 默认带上——有选区几乎总意味着「我说的是这一段」。摘掉之后在编辑器里重新
   * 划一次就会再带上（`selection` 换了新值，这个开关也跟着复位）。
   */
  const [detached, setDetached] = useState(false);

  const taRef = useRef<HTMLTextAreaElement>(null);
  const placeSelection = useKeptSelection(taRef, draft);
  // 右键 → 存为片段：输入框和每条气泡共用。
  const snippetSave = useSnippetSave();
  const mirrorRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // ── 稿面折叠（规则同对话助手的 transcriptFold，纯显示层）──
  // 一场长戏的每一轮都渲染着逐行解析的 ScriptText，没有折叠时整场戏的 DOM
  // 都陪着最新一轮重渲染。transcript 资产和 wire history 都不动。
  const [showAllTurns, setShowAllTurns] = useState(false);
  const foldableAt = useMemo(
    () =>
      foldBoundary(
        (session?.turns ?? []).map((tn) => (tn.speaker === "author" ? "user" : "assistant")),
      ),
    [session?.turns],
  );
  const foldAt = showAllTurns ? 0 : foldableAt;
  const hiddenTurns = useMemo(
    () => (session?.turns ?? []).slice(0, foldAt).filter((tn) => tn.speaker === "author").length,
    [session?.turns, foldAt],
  );
  // 展开/收起会在视口**上方**增删内容，不补偿的话稿面会瞬移（同 AgentChat）。
  const foldAdjust = useRef<{ height: number; top: number } | null>(null);
  const toggleFold = () => {
    const el = scrollRef.current;
    if (el) foldAdjust.current = { height: el.scrollHeight, top: el.scrollTop };
    setShowAllTurns((v) => !v);
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const prev = foldAdjust.current;
    if (!el || !prev) return;
    foldAdjust.current = null;
    el.scrollTop = Math.max(0, prev.top + (el.scrollHeight - prev.height));
  }, [showAllTurns]);

  // 被这个 agent 阻塞住的卡片。按 surface 取，而不是把 agentStore 的队列整个
  // 渲染出来——三个 agent 并发时，不区分就等于每个面板都显示别人的卡片，而
  // 旁白的那张会跑到「对话助手」tab 里去（lib/agent/approvalRouting）。
  const approvals = cardsForSurface(useAgentStore((s) => s.pending), agent.id);
  const roundLimits = cardsForSurface(useAgentStore((s) => s.pendingRoundLimits), agent.id);
  const truncations = cardsForSurface(useAgentStore((s) => s.pendingTruncations), agent.id);

  const loreIndex = useLoreStore((s) => s.index);
  const fileTree = useProjectStore((s) => s.fileTree);
  const projectPath = useProjectStore((s) => s.projectPath);
  const refThumbs = useImageThumbnails(
    refs.flatMap((r) => (r.kind === "image" ? [r.file.path] : [])),
    48,
  );
  const { dragging, dropping, dropProps } = useDropAttachments({
    enabled: !!projectPath,
    target: { kind: "roleplay", agentId: agent.id },
    getCurrentRefs: () => roleplayComposerOf(useComposerStore.getState(), agent.id).refs,
    setRefs,
    setError: setRefError,
    onAttached: () => taRef.current?.focus(),
  });
  const paneRef = useRef<HTMLDivElement>(null);
  const compactInspector = useNarrow(paneRef, 880);
  const avatarPath = useMemo(() => {
    if (agent.kind === "narrator" || !agent.primaryDirPath) return null;
    for (const entities of Object.values(loreIndex)) {
      const hit = entities.find((e) => isSamePath(e.dirPath, agent.primaryDirPath));
      if (hit) return hit.avatarPath;
    }
    return null;
  }, [loreIndex, agent.kind, agent.primaryDirPath]);
  const avatarUrl = useImageDataUrl(avatarPath);

  /* 取材条上失效绑定那一行的「解除绑定」：摘掉这一条路径。扮演指令住在人设卡里而
     不在 agent 上，而 updateAgent 的 draft 要它——读回来原样写回，别的字段照抄。 */
  const unbindPath = useCallback(async (path: string) => {
    if (!projectPath) return;
    try {
      const instruction = await loadPersonaCard(projectPath, agent.id, { strict: true });
      if (useRoleplayStore.getState().projectPath !== projectPath) return;
      if (agent.kind === "character") {
        const nextKnowledge = removeStalePathFromKnowledge(agent, loreIndex, path);
        const nextBound = residentPathsForAgent({ ...agent, knowledge: nextKnowledge }, loreIndex);
        await updateAgent(agent.id, {
          kind: agent.kind, name: agent.name, primaryDirPath: agent.primaryDirPath,
          boundPaths: nextBound, knowledge: nextKnowledge, modelId: agent.modelId, instruction,
        });
      } else {
        await updateAgent(agent.id, {
          kind: agent.kind, name: agent.name, primaryDirPath: agent.primaryDirPath,
          boundPaths: agent.boundPaths.filter(p => p !== path), modelId: agent.modelId, instruction,
        });
      }
    } catch (cause) {
      setRefError(t("roleplay.editor.saveFailed", { error: String(cause) }));
    }
  }, [projectPath, agent, loreIndex, updateAgent, t]);

  const grantConfidant = useCallback(async (dirPath: string, facetFile: string) => {
    if (!projectPath) return;
    const pin = facetKey(dirPath, facetFile);
    const activeBound = residentPathsForAgent(agent, loreIndex);
    if (activeBound.some((p) => pathKey(p) === pathKey(pin))) return;
    try {
      const instruction = await loadPersonaCard(projectPath, agent.id, { strict: true });
      if (useRoleplayStore.getState().projectPath !== projectPath) return;
      const nextKnowledge = grantConfidantInKnowledge(agent, loreIndex, dirPath, facetFile);
      const nextBound = residentPathsForAgent({ ...agent, knowledge: nextKnowledge }, loreIndex);
      await updateAgent(agent.id, {
        kind: agent.kind, name: agent.name, primaryDirPath: agent.primaryDirPath,
        boundPaths: nextBound, knowledge: nextKnowledge, modelId: agent.modelId, instruction,
      });
    } catch (cause) {
      setRefError(t("roleplay.editor.saveFailed", { error: String(cause) }));
    }
  }, [projectPath, agent, loreIndex, updateAgent, t]);
  // `@` 选中的文件还在读：按角色记，切走再切回的新实例也看得见旧实例在读。
  // 读失败了也按角色记：发起读取的实例可能已经不在，拒绝提示由屏上这一个（或
  // 下一个挂上这位角色的）显示，显示过就取走。抽屉收起的退场动画期间这个实例
  // 还挂着、但没人看得见，那时不取，留给下一个。
  const { reading, failure: readFailure, track: trackRead, fail: failRead, take: takeReadFailure } =
    useMentionReads(`roleplay:${agent.id}`);
  const isPresent = useIsPresent();
  useEffect(() => {
    if (!readFailure || !isPresent) return;
    takeReadFailure(readFailure);
    setRefError(readFailure.message);
  }, [readFailure, takeReadFailure, isPresent]);
  // 键盘的组字判断走这里，不看下面那个裸 `composing`：那个只为镜像层服务，而
  // Windows 上 compositionend 先于同一下 Enter 的 keydown 到，它已经翻回 false
  // 了（lib/ime）——拿它当门，输入法提交拼音的那一下 Enter 会选中一行或把话发出去。
  const ime = useImeGuard();

  const models = useAiStore((s) => s.models);
  const modelGroups = useAiStore((s) => s.modelGroups);
  const providers = useAiStore((s) => s.providers);
  const subAgents = useAiStore((s) => s.subAgents);
  const activeModelId = useAiStore((s) => s.activeModelId);
  const boundModels = useMemo(
    () => resolveModelSelection(agent.modelId ?? activeModelId, chatModels(models), modelGroups, (model) => !!providerFor(model, providers)),
    [models, modelGroups, providers, agent.modelId, activeModelId],
  );
  const boundModel = boundModels[0];
  // The window the run plans with — the author's, else the platform's.
  const contextWindow = usePlannedLimits(boundModel).contextSize;
  const disabledSubs = session?.disabledSubAgents ?? EMPTY_SUBS;
  // 过 `subAgentsFor`：下面两个消费者都必须和 `roleplayStore` 跑时看到的是
  // 同一份 subs——`canSeeImages` 决定附件候选，`toolTokens` 画的是折叠线。
  const effectiveSubs = useMemo(
    () => subAgentsFor(agent.kind, withSessionOverrides(subAgents, disabledSubs)),
    [agent.kind, subAgents, disabledSubs],
  );
  /**
   * 这条链看不看得见图片：本模型是多模态，或者识图子代理还开着。看不见就不把
   * 图片放进候选——挂一个模型物理上读不到的附件，作者只会看见一个芯片，然后
   * 角色像什么都没有一样回答。
   */
  const canSeeImages = boundModels.some((model) => chainCanSeeImages(model, effectiveSubs, models, modelGroups))
    || chainCanSeeImages(undefined, effectiveSubs, models, modelGroups);

  const selection = useAiTaskStore((s) => s.selection);
  useEffect(() => { setDetached(false); }, [selection]);
  const quote = !detached && selection ? selection : undefined;

  const loreBudgetTokens = useAppStore((s) => s.loreBudgetTokens);
  const setLoreBudgetTokens = useAppStore((s) => s.setLoreBudgetTokens);
  /**
   * 「提高预算」跨一档，和写作面板那个同名入口走同一条梯子——两处都叫「提高
   * 预算」，点下去却跨不同的步长，是最容易让作者对不上账的一种不一致。
   */
  const raiseLoreBudget = () => {
    const next = LORE_BUDGET_OPTIONS.find((n) => n > loreBudgetTokens);
    setLoreBudgetTokens(next ?? Math.min(LORE_BUDGET_MAX, loreBudgetTokens * 2));
  };

  const contextUtilization = useAppStore((s) => s.contextUtilization);
  const autoCompact = useAppStore((s) => s.autoCompact);
  const compactTriggerTokens = useAppStore((s) => s.compactTriggerTokens);
  const compactTriggerRatio = useAppStore((s) => s.compactTriggerRatio);
  /**
   * 工具 schema 的开销。按**路由之后**的工具算（子代理会摘掉 read_image、补上
   * delegate），否则这一段会和它旁边那排芯片说的不是同一回事。
   *
   * 走 `plannedToolTokens` 而不是自己拼 `estimateToolsTokens(getToolDefinitions(
   * routePlannedTools(...)))`：`roleplayStore` 算 `messageCeiling` 用的就是它，
   * 而构成条画的那条折叠线必须和运行时真正的触发点是同一个数。手抄一份等价实现
   * 是这类漂移的标准起点——它今天恰好相等（扮演的 finishPolicy 是 force-text，
   * 没有 handoff 那一项），明天就未必。`toolCost` 的注释写着「一个函数，一个定义」。
   */
  const toolTokens = useMemo(
    () => plannedToolTokens(presetFor(agent.kind), effectiveSubs, models, { providers, modelGroups }),
    [agent.kind, effectiveSubs, models, providers, modelGroups],
  );
  const terms = useTerms();
  const contextVersion = session?.contextVersion ?? 0;
  const context = useMemo(
    () => computeContextBreakdown(
      session?.history ?? null,
      session?.meta ?? null,
      toolTokens,
      effectiveInputCeiling(contextWindow, contextUtilization, toolTokens),
      contextWindow ?? 0,
      { autoCompact, triggerTokens: compactTriggerTokens, triggerRatio: compactTriggerRatio },
      inputCeilingFor(contextWindow, contextUtilization),
    ),
    // `contextVersion` 才是真正的触发器：history 是就地改的，引用永远不变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session?.history, session?.meta, contextVersion, toolTokens, contextWindow, contextUtilization,
      autoCompact, compactTriggerTokens, compactTriggerRatio],
  );

  /**
   * 预估态要的四样：三段 token、常驻里的主角名、只进了标题的条数、失效条数。
   *
   * `preflight` 由 `checkBindings` / `refreshPreflight` 维护（store 级，因为它对
   * 没打开过的 agent 也要存在）。没有它就不画预估——宁可维持现状，也别画一条
   * 编出来的条。
   */
  const preflight = useRoleplayStore((s) => s.preflight[agent.id]);
  const preflightBar = useMemo(() => {
    if (!preflight) return null;
    return {
      pre: computePreflightBreakdown(
        preflight,
        toolTokens,
        effectiveInputCeiling(contextWindow, contextUtilization, toolTokens),
        contextWindow ?? 0,
      ),
      resident: preflight.resident.filter((p) => p.kind === "primary").map((p) => p.name),
      unexpanded: preflight.resident.filter((p) => p.unexpanded).length,
      stale: preflight.stalePaths.length,
    };
  }, [preflight, toolTokens, contextWindow, contextUtilization]);

  const candidates: MentionItem[] = useMemo(() => [
    ...Object.values(loreIndex).flat().map((entity): MentionItem => ({ type: "lore", entity })),
    ...projectFilesFromTree(fileTree)
      .filter((f) => f.kind === "text" || (f.kind === "image" && canSeeImages))
      .map((file): MentionItem => ({ type: "file", file })),
  ], [loreIndex, fileTree, canSeeImages]);

  // 生成中的计时。1000ms 而不是 100ms：seconds 只有一个消费者（:985 的名标），
  // 但本组件 1500+ 行且无 memo，每次 setSeconds 都会连整条 transcript 一起重渲——
  // 而那正是流式追加正在进行的时刻。整秒与 AgentChat.tsx / WriterStrip.tsx /
  // LoreRunProgress.tsx 三处计时器一致。
  useEffect(() => {
    if (!isRunning) { setSeconds(0); return; }
    const started = Date.now();
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  /**
   * 镜像层跟着 textarea 滚。
   *
   * 超过可见行数之后 textarea 会自己滚（光标要跟着走），镜像层不跟就等于带色
   * 的字停在原地、光标和真正的文本各走各的。
   *
   * 只挂 onScroll 不够，因为组字期间镜像层是**卸载**的（让位给原生文本），
   * 组完字重新挂上来时 scrollTop 归零——而这中间 textarea 早滚下去了。中文
   * 输入法下每打一个词都会撞上这条。所以 draft / composing 一变就补一次。
   */
  const syncMirror = () => {
    const ta = taRef.current, mirror = mirrorRef.current;
    if (ta && mirror) mirror.scrollTop = ta.scrollTop;
  };
  useLayoutEffect(syncMirror, [draft, composing]);

  // 新内容到达就滚到底。用 layout effect，否则会看到一帧的旧位置。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [session?.turns.length, session?.streaming]);

  useEffect(() => {
    setShowArchive(false);
    if (!projectPath) { setArchives([]); return; }
    let alive = true;
    void listArchives(projectPath, agent.id)
      .then((list) => { if (alive) setArchives(list); })
      .catch(() => { if (alive) setArchives([]); });
    return () => { alive = false; };
    // turnCount 变化 = 这个 agent 刚被「新开会话」（归零）或又聊了一轮，
    // 前者会多出一场存档。
  }, [projectPath, agent.id, agent.turnCount]);

  /**
   * 这一场带着的前情：常驻层里那条唯一 `open` 的 `scene`。
   *
   * 从记忆里取而不是另存一份——它本来就是一条记忆，作者在记事本里改完，稿面顶端
   * 立刻跟着变，不需要第二条同步路径。
   */
  const latestRecap = useMemo(() => {
    const open = (session?.memory ?? []).filter((m) => m.kind === "scene" && m.status === "open");
    return open.length ? open[open.length - 1] : null;
  }, [session?.memory]);

  const charKnowledge = useMemo(
    () => effectiveKnowledge(agent, loreIndex),
    [agent, loreIndex],
  );
  const isRestrictedPool = charKnowledge?.mode === "restricted";
  const effectiveBoundPaths = useMemo(
    () => residentPathsForAgent(agent, loreIndex),
    [agent, loreIndex],
  );
  const boundCount = effectiveBoundPaths.length;
  const poolCount = charKnowledge?.pool.length ?? 0;
  const tempPersonaEntity = useMemo(() => {
    if (!isRestrictedPool) return null;
    const persona = agent.authorPersona ?? globalAuthorPersona;
    const resolved = resolveCharacterKnowledge(agent, loreIndex, persona);
    if (!resolved.temporaryPersonaDir) return null;
    return Object.values(loreIndex).flat().find((e) => e.dirPath === resolved.temporaryPersonaDir) ?? null;
  }, [isRestrictedPool, agent, globalAuthorPersona, loreIndex]);
  const openMemoryCount = (session?.memory ?? []).filter((m) => m.status === "open").length;
  const memoriesByTurn = useMemo(() => {
    const map = new Map<number, MemoryRecord[]>();
    for (const m of session?.memory ?? []) {
      if (m.turn <= 0) continue;
      const list = map.get(m.turn) ?? [];
      list.push(m);
      map.set(m.turn, list);
    }
    return map;
  }, [session?.memory]);

  /* 作者点的那一句可能正贴着可视区下沿，确认条会长在折线以下——`nearest` 只在
     真的看不见时才滚，看得见就什么也不做。 */
  useEffect(() => {
    if (rewindTo !== null) rewindBarRef.current?.scrollIntoView({ block: "nearest" });
  }, [rewindTo]);

  /* 回退的确认。用 transcript 里的原话做提示——作者要撤销的是**这一句**和它之后
     的一切，而那一句自己是最准确的说明；所以它渲染在那一句下面，不在稿面底部。 */
  const rewindConfirm = rewindTo === null ? null : (
    <div className={styles.rewindBar} ref={rewindBarRef}>
      <span className={styles.rewindText}>
        {t("roleplay.rewind.confirm", {
          n: (session?.turns.length ?? 0) - rewindTo + 1,
          defaultValue: `撤销这一句和它之后的 ${(session?.turns.length ?? 0) - rewindTo + 1} 条记录，原文回到输入框。这一段之后记下的事也会一并撤销。`,
        })}
      </span>
      <button
        type="button"
        className={styles.rewindCancel}
        onClick={() => setRewindTo(null)}
      >
        {t("common.cancel", { defaultValue: "取消" })}
      </button>
      <button
        type="button"
        className={styles.rewindGo}
        onClick={() => {
          const at = rewindTo;
          setRewindTo(null);
          void rewind(agent.id, at).then((text) => {
            if (text === null) return;
            // 回退是整段换回那一问，不是作者在改：光标放到末尾，不按旧草稿里的位置搬。
            placeSelection({ start: text.length, end: text.length, dir: "none" }, text);
            setDraft(text);
            taRef.current?.focus();
          });
        }}
      >
        {t("roleplay.rewind.go", { defaultValue: "回退" })}
      </button>
    </div>
  );

  const jumpToTurn = (turn: number) => {
    // 显式 behavior 会压过 global.css 的 `scroll-behavior: auto !important`（方案 051），
    // 所以减动效要在这里自己判一次。体例同 LoreReadView.tsx 里 scrollTo 前那次 reduced 判断。
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const turnId = `rp-turn-${turn}`;
    if (!document.getElementById(turnId)) setShowAllTurns(true);
    // The editor can still be covering the transcript until React commits its close.
    requestAnimationFrame(() => {
      scrollRef.current?.querySelector(`#${turnId}`)
        ?.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    });
  };
  useLayoutEffect(() => {
    if (!jumpRef) return;
    jumpRef.current = jumpToTurn;
    return () => {
      if (jumpRef.current === jumpToTurn) jumpRef.current = null;
    };
  });
  // 归纳中不发：store 会拒绝，这里让按钮先说清楚。`@` 选中的文件还在读也不发：
  // 发出去的是不带附件的 `@潮`，读完的附件落进清空的输入框。
  const canSend = draft.trim().length > 0 && !compacting && !reading && !dropping;

  const doSend = () => {
    if (!canSend) return;
    void send(agent.id, draft, refs, quote);
    clearComposer();
    // 放行发送的 Enter（哪个档都没命中的 @）不会自己关掉提名；空列表的选择器
    // 现在会留在屏上，不关它就一直挂在空输入框上方吃 Tab 和方向键。
    mention.close();
    setRefError(null);
    // 发完就摘掉：同一段选区跟着后面每一条消息一路走下去，是在替作者做一个他
    // 只做过一次的决定。想再带上，在编辑器里重新划一次。
    setDetached(true);
  };

  // 作用域、打分、截断（设计稿 02i）都在共用的 hook 里，宿主不另写一份规则；
  // `mentionSearch.open` 是选择器唯一的门。
  const mentionSearch = useMentionSearch(candidates, mention, projectPath);

  /**
   * 「+ 引用」按钮只是替作者敲了一个 `@`。
   *
   * 走同一条 splice，是为了只有一条代码路径：选中的东西以同样的方式落进正文，
   * 芯片也以同样的方式出现。否则「点按钮加的」和「打 @ 加的」会长出两套语义。
   */
  const openMentionFor = () => {
    const el = taRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret);
    // `foo@bar` 是地址不是提名——findMention 拒绝跟在 ASCII 词字符后面的 `@`，
    // 所以这里先补一个边界，别丢下一个什么都打不开的 `@`。中文不需要。
    const pad = /[\w@]$/.test(before) ? " " : "";
    const at = caret + pad.length;
    const next = `${before}${pad}@${draft.slice(caret)}`;
    setDraft(next, at + 1);
    mention.sync(next, at + 1);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + 1, at + 1);
    });
  };
  /**
   * 图例点一下＝把光标所在的那一行改成那一类（判定与改写都在
   * {@link applyLineKind}，这里只负责把结果送回输入框）。
   *
   * 走和 `openMentionFor` 同一条 `setDraft` + `mention.sync` + `setSelectionRange`：
   * 镜像层、提名状态、光标由同一次编辑一起更新，「点出来的」和「手打的」才不会
   * 分岔成两套行为。
   */
  const applyKind = (kind: ScriptSegmentKind) => {
    const el = taRef.current;
    const { text, caret } = applyLineKind(draft, el?.selectionStart ?? draft.length, kind);
    setDraft(text, caret);
    mention.sync(text, caret);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  };

  const applyHint = (name: string) =>
    t("roleplay.syntax.applyHint", { name, defaultValue: `把光标所在的那一行改成${name}` });

  const refKeys = useMemo(() => new Set(refs.map(attachedKey)), [refs]);

  /**
   * 正文已经常驻在上下文里的条目——`@` 它们不会再内联第二份（`roleplayStore.send`
   * 也照这个集合过滤），列表里标一句「已常驻」把这件事说清楚，否则作者只会看到
   * 「我引用了它，可它好像没被当回事」。
   */
  const resident = useMemo(
    () => residentCoreDirs(agent, session?.meta ?? null, loreIndex),
    [agent, session?.meta, loreIndex],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 选择器在屏上就先走它的键（空档也在——chip 行留着，作者才能 Tab 出去或
    // Esc 关掉）；哪儿都没命中的 Enter 落到下面照常发送。见 mentionKeyDown。
    if (mentionKeyDown(e, mention, mentionSearch, ime.isComposing(e), (item) => void handlePickMention(item))) return;
    if (e.key === "Enter" && !e.shiftKey && !ime.isComposing(e)) {
      e.preventDefault();
      doSend();
    }
  };

  /**
   * 选中之后：先把文件读完，再落 `@[名字]`——和对话助手、知识库弹窗同一个顺序。
   *
   * 从前是先落字再读：读图那段时间里草稿已经写着 `@[名字]`，附件还没挂上，选择器
   * 也已经关了，这时一下 Enter 就把「提了却没图」的消息发了出去。先读后落，读的
   * 期间选择器一直开着，Enter 归它（至多重复选中同一项，落字只落一次——`accept`
   * 记账——附件按 key 去重）；但鼠标点「发送」、或打「，」关掉提名后按 Enter 都
   * 绕得过选择器，所以真正拦住发送的是 `canSend` 里的 `!reading`：从选中到落完字
   * 都算在读（`trackRead`）。读不到或太大就只报错、不落字，草稿里不会留一个没带
   * 附件的引用。代价是大图要读完才看见 `@[名字]`，另两处一直如此。
   */
  const handlePickMention = async (item: MentionItem) => {
    if (refKeys.has(mentionKey(item))) { mention.close(); return; }
    const claim = mention.claim(draft);
    if (!claim) return;
    // 读到落完字为止都算「在读」：计数一落就重渲染（比 await 之后的代码早一个
    // 微任务），那一刻草稿里还没有附件和 `@[名字]`。
    await trackRead(async () => {
      setRefError(null);
      // 挂到那一刻的列表上，且只挂一次：读的期间又选了一次同一项，是同一份附件。
      const attach = (ref: AttachedItem) =>
        setRefs((r) => (r.some((a) => attachedKey(a) === mentionKey(item)) ? r : [...r, ref]));
      if (item.type === "lore") {
        attach({ kind: "lore", entity: item.entity });
      } else if (item.file.kind === "image") {
        try {
          // 可能是缩过的：超上限的图先缩再发，只有缩完仍超的才在下面被拒。
          const { dataUrl, bytes, downscaled } = await imageForModel(item.file.path);
          // 在**选中的这一刻**就拒绝，不留到发送时：那时作者早忘了自己挑过什么，
          // 一条悄悄少了张图的消息从记录上根本看不出来。
          if (bytes.length > MAX_IMAGE_BYTES) {
            failRead(t("roleplay.composer.imageTooLarge", {
              name: item.file.name,
              size: (bytes.length / 1024 / 1024).toFixed(1),
              max: MAX_IMAGE_BYTES / 1024 / 1024,
              defaultValue: `${item.file.name} 太大（${(bytes.length / 1024 / 1024).toFixed(1)}MB，上限 ${MAX_IMAGE_BYTES / 1024 / 1024}MB）`,
            }));
            return;
          }
          attach({ kind: "image", file: item.file, dataUrl, downscaled });
        } catch {
          failRead(t("roleplay.composer.refUnreadable", {
            name: item.file.name, defaultValue: `读不到 ${item.file.name}`,
          }));
          return;
        }
      } else if (projectPath) {
        try {
          const content = await readFile(item.file.path);
          attach({ kind: "text", file: item.file, content });
        } catch {
          failRead(t("roleplay.composer.refUnreadable", {
            name: item.file.name, defaultValue: `读不到 ${item.file.name}`,
          }));
          return;
        }
      }
      // 落进 store 里**此刻**的草稿：updater 的参数由 zustand 给、只跑一次，读的
      // 期间作者接着打的字不会被闭包里的旧草稿盖掉。落上了 `accept` 会自己关掉选择器。
      // 选区取此刻的（两端都要），经这次替换平移，渲染之后放回去（useKeptSelection）；
      // 这个实例已经不在了就是 null，切回来的新实例按改动自己搬。
      const sel = selectionOf(taRef.current);
      landDraft((now) => {
        // 框里显示的正是 `now` 时，读到的选区才在这段文本的坐标里；之前另一处落字
        // 已写进 store 还没渲染，就交给渲染时读 DOM 那一份（useKeptSelection）。
        const landed = mention.accept(now, item, claim, projectPath, taRef.current?.value === now ? sel : null);
        placeSelection(landed.sel, landed.text);
        return landed.text;
      });
    });
  };

  const boundEntries = useMemo(() => {
    const pins = resolveLorePins(effectiveBoundPaths, Object.values(loreIndex).flat());
    return effectiveBoundPaths.map((raw) => {
      const pin = pins.get(raw);
      const entity = pin?.entity;
      const facet = entity?.facets?.find((f) => f.file === pin?.facetFile);
      const gone = !pin;
      return {
        raw,
        label: entity
          ? `${entity.name}${facet ? ` · ${facet.title}` : ""}`
          : baseName(raw),
        gone,
      };
    });
  }, [effectiveBoundPaths, loreIndex]);

  const poolEntries = useMemo(() => {
    if (!charKnowledge) return [];
    const byKey = new Map(Object.values(loreIndex).flat().map((e) => [pathKey(e.dirPath), e] as const));
    return charKnowledge.pool.map((item) => {
      const entity = byKey.get(pathKey(item.dirPath));
      const { resident: resCount, hidden: hidCount } = entity
        ? countLiveFacetOverrides(entity.facets, item.facets)
        : {
            resident: Object.values(item.facets ?? {}).filter((v) => v === "resident").length,
            hidden: Object.values(item.facets ?? {}).filter((v) => v === "hidden").length,
          };
      const tags: string[] = [];
      if (item.core === "resident") tags.push(t("roleplay.knowledge.coreResidentShort", { defaultValue: "主条目常驻" }));
      if (resCount > 0) tags.push(t("roleplay.knowledge.facetResidentCount", { n: resCount, defaultValue: `${resCount} 常驻` }));
      if (hidCount > 0) tags.push(t("roleplay.knowledge.facetHiddenCount", { n: hidCount, defaultValue: `${hidCount} 隐藏` }));
      return {
        dirPath: item.dirPath,
        label: entity
          ? `${entity.name}${tags.length ? `（${tags.join(" · ")}）` : ""}`
          : baseName(item.dirPath),
        gone: !entity,
      };
    });
  }, [charKnowledge, loreIndex, t]);

  const primaryResidentEntries = useMemo(() => {
    if (!charKnowledge?.primaryFacets || !agent.primaryDirPath) return [];
    const primaryEntity = Object.values(loreIndex).flat().find((e) => isSamePath(e.dirPath, agent.primaryDirPath));
    return Object.entries(charKnowledge.primaryFacets)
      .filter(([, vis]) => vis === "resident")
      .map(([file]) => {
        const facet = primaryEntity?.facets.find((f) => f.file === file);
        return {
          key: `${agent.primaryDirPath}#${file}`,
          label: `${primaryEntity?.name ?? agent.name} · ${facet?.title ?? file}`,
          gone: !facet,
        };
      });
  }, [charKnowledge, agent.primaryDirPath, agent.name, loreIndex]);

  return (
    <div ref={paneRef} className={styles.pane}>
      <div className={styles.main} inert={compactInspector && showMemory} {...dropProps}>
      {/* ── 舞台顶栏 · 46px ── */}
      <header className={`${styles.band} ${showMemory ? styles.bandNarrow : ""}`}>
        <div className={styles.bandLeft}>
          <span className={`${styles.bandAvatar} ${agent.kind === "narrator" ? styles.bandAvatarNarrator : ""}`} aria-hidden>
            {agent.kind === "narrator"
              ? <Feather size={14} strokeWidth={1.8} />
              : avatarUrl
                ? <img src={avatarUrl} alt="" />
                : avatarGlyph(agent.name)}
          </span>
          <span className={styles.bandName}>{agent.name}</span>
          {agent.kind === "narrator" && <span className={styles.kindTag}>NARRATOR</span>}
          <button
            ref={bindTriggerRef}
            type="button"
            className={`${styles.bandPillBtn} ${showBindings ? styles.bandBtnOn : ""}`}
            onClick={() => setShowBindings((v) => !v)}
            aria-expanded={showBindings}
          >
            <Layers size={12} strokeWidth={1.8} />
            <span>
              {isRestrictedPool
                ? boundCount > 0
                  ? t("roleplay.band.poolAndResident", {
                      n: poolCount, m: boundCount, defaultValue: `知识池 ${poolCount} · 常驻 ${boundCount}`,
                    })
                  : t("roleplay.band.poolOnly", {
                      n: poolCount, defaultValue: `知识池 ${poolCount} 条`,
                    })
                : t("roleplay.band.bound", { n: boundCount, defaultValue: `绑定 ${boundCount} 项` })}
            </span>
            <ChevronDown size={10} strokeWidth={2.2} />
          </button>
          <div className={styles.modelSlot}>
            <ModelSelector
              prefix={t("roleplay.band.modelScope", { defaultValue: "本角色" })}
              value={agent.modelId ?? undefined}
              onChange={(id) => void setAgentModel(agent.id, id)}
              onFollowGlobal={() => void setAgentModel(agent.id, null)}
            />
          </div>
        </div>

        <div className={styles.bandRight}>
          <span className={styles.isolation}>
            {agent.kind === "narrator"
              ? t("roleplay.band.narratorScope", { defaultValue: "可读全部角色记录" })
              : t("roleplay.band.isolated", { defaultValue: "记忆独立" })}
          </span>
          <button
            type="button"
            className={styles.bandActionBtn}
            onClick={event => onEdit(jumpToTurn, "settings", event.detail > 0)}
            title={t("roleplay.editAgent", { defaultValue: "角色配置" })}
          >
            <SlidersHorizontal size={13} strokeWidth={1.8} />
            <span>{t("roleplay.editAgent", { defaultValue: "角色配置" })}</span>
          </button>
          {archives.length > 0 && (
            <button
              type="button"
              className={styles.bandActionBtn}
              onClick={() => setShowArchive(true)}
              title={t("roleplay.archive.view", { defaultValue: "查看归档" })}
            >
              <History size={13} strokeWidth={1.8} />
              <span>{t("roleplay.archive.bar", { n: archives.length, defaultValue: `已封存 ${archives.length} 场` })}</span>
            </button>
          )}
          <button
            type="button"
            className={`${styles.bandActionBtn} ${showMemory ? styles.bandActionActive : ""}`}
            onClick={() => setShowMemory((v) => !v)}
            aria-expanded={showMemory}
            title={t("roleplay.memory.open", { defaultValue: "记事本" })}
          >
            {showMemory ? <PanelRightClose size={14} strokeWidth={1.8} /> : <PanelRightOpen size={14} strokeWidth={1.8} />}
            <span>{t("roleplay.memory.open", { defaultValue: "记事本" })}</span>
            {openMemoryCount > 0 && <span className={styles.memoryCount}>{openMemoryCount}</span>}
          </button>
        </div>
      </header>

      {showBindings && (
        <div ref={bindPopoverRef} className={styles.bindPopover}>
          {isRestrictedPool ? (
            <>
              <div className={styles.bindHead}>
                {t("roleplay.band.poolList", { n: poolCount, defaultValue: `知识池 · ${poolCount} 条` })}
              </div>
              {poolEntries.length === 0 && !tempPersonaEntity && (
                <div className={styles.bindEmpty}>{t("roleplay.band.poolNone", { defaultValue: "知识池内暂无其他条目" })}</div>
              )}
              {tempPersonaEntity && (
                <div className={styles.bindRow}>
                  <span className={styles.bindDotTemp} />
                  <span className={styles.bindLabel}>
                    {t("roleplay.band.tempPersonaRow", {
                      name: tempPersonaEntity.name,
                      defaultValue: `临时入池：${tempPersonaEntity.name}（当前对话者）`,
                    })}
                  </span>
                </div>
              )}
              {poolEntries.map((p) => (
                <div key={p.dirPath} className={`${styles.bindRow} ${p.gone ? styles.bindRowGone : ""}`}>
                  <span className={p.gone ? styles.bindDotGone : styles.bindDot} />
                  <span className={styles.bindLabel}>{p.label}</span>
                  {p.gone && <span className={styles.bindGoneTag}>{t("roleplay.band.deleted", { defaultValue: "已删除" })}</span>}
                </div>
              ))}
              {primaryResidentEntries.length > 0 && (
                <>
                  <div className={styles.bindSubHead}>
                    {t("roleplay.band.primaryResidentList", {
                      n: primaryResidentEntries.length,
                      defaultValue: `主角常驻特征 · ${primaryResidentEntries.length}`,
                    })}
                  </div>
                  {primaryResidentEntries.map((r) => (
                    <div key={r.key} className={`${styles.bindRow} ${r.gone ? styles.bindRowGone : ""}`}>
                      <span className={r.gone ? styles.bindDotGone : styles.bindDot} />
                      <span className={styles.bindLabel}>{r.label}</span>
                      {r.gone && <span className={styles.bindGoneTag}>{t("roleplay.band.deleted", { defaultValue: "已删除" })}</span>}
                    </div>
                  ))}
                </>
              )}
            </>
          ) : (
            <>
              <div className={styles.bindHead}>
                {t("roleplay.band.boundList", { n: boundCount, defaultValue: `本次对话注入的条目 · ${boundCount}` })}
              </div>
              {boundEntries.length === 0 && (
                <div className={styles.bindEmpty}>{t("roleplay.band.boundNone", { defaultValue: "没有绑定任何条目" })}</div>
              )}
              {boundEntries.map((b) => (
                <div key={b.raw} className={`${styles.bindRow} ${b.gone ? styles.bindRowGone : ""}`}>
                  <span className={b.gone ? styles.bindDotGone : styles.bindDot} />
                  <span className={styles.bindLabel}>{b.label}</span>
                  {b.gone && <span className={styles.bindGoneTag}>{t("roleplay.band.deleted", { defaultValue: "已删除" })}</span>}
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {isStale && (
        <div className={styles.staleBar}>
          <span className={styles.staleDot} />
          <span className={styles.staleText}>
            {t("roleplay.stale.body", { defaultValue: "绑定内容被改过（条目、人设或身份），本次对话用的还是旧版本。" })}
          </span>
          <div className={styles.spacer} />
          <button
            type="button"
            className={styles.staleBtn}
            onClick={() => void refreshBinding(agent.id)}
            disabled={compacting}
          >
            {t("roleplay.stale.refresh", { defaultValue: "刷新绑定" })}
          </button>
        </div>
      )}

      {/* ── 稿面 ── */}
      <div className={styles.scroll} ref={scrollRef}>
        <div className={styles.column}>
          {/* 「这一场之前还有几场」。放在稿面最上方而不是信息带里，因为它讲的
              正是这个位置的事——再往上就没有了。 */}
          {/* 存档带 + 前情提要**是一件东西**（设计稿 2f）：一条压在稿面顶端的带子，
              前情挂在它下面。它不是一轮对话——没有左规、没有名标、不占正文的行距，
              靠满栏底色和上下两道细线把自己和对话分开。 */}
          {(archives.length > 0 || latestRecap) && (
            <div className={styles.sceneBand}>
              <div className={styles.bandTop}>
                <span className={styles.bandScene}>
                  {latestRecap && archives.length > 0
                    ? t("roleplay.band.sceneFrom", {
                        n: sceneNo, prev: sceneNo - 1,
                        defaultValue: `第 ${sceneNo} 场 · 接续自第 ${sceneNo - 1} 场`,
                      })
                    : t("roleplay.band.sceneNo", {
                        n: sceneNo, defaultValue: `第 ${sceneNo} 场`,
                      })}
                </span>
                <div className={styles.spacer} />
                {archives.length > 0 && (
                  <button
                    type="button"
                    className={styles.bandLink}
                    onClick={() => setShowArchive(true)}
                  >
                    {t("roleplay.archive.bar", {
                      n: archives.length, defaultValue: `已封存 ${archives.length} 场`,
                    })}
                    {" · "}
                    {t("roleplay.archive.view", { defaultValue: "查看" })}
                  </button>
                )}
              </div>

              {latestRecap && !recapFolded && (
                <div className={styles.recapBody}>
                  <div className={styles.recapHead}>
                    <span className={styles.recapTag}>
                      {t("roleplay.memory.kind.scene", { defaultValue: "前情" })}
                    </span>
                    <span className={styles.recapNote}>
                      {t("roleplay.band.recapNote", {
                        name: agent.name, defaultValue: `${agent.name}记得的，不是你写的`,
                      })}
                    </span>
                    <div className={styles.spacer} />
                    <button
                      type="button"
                      className={styles.bandLink}
                      onClick={() => setRecapFolded(true)}
                    >
                      {t("roleplay.band.fold", { defaultValue: "收起" })}
                    </button>
                  </div>
                  <div className={styles.recapTitle}>{latestRecap.title}</div>
                  <div className={styles.recapText}>{latestRecap.body}</div>
                  <div className={styles.recapActions}>
                    <button type="button" className={styles.bandLink} onClick={() => setShowMemory(true)}>
                      {t("roleplay.band.editRecap", { defaultValue: "改这份前情" })}
                    </button>
                    {archives.length > 0 && (
                      <>
                        <span className={styles.recapSep} />
                        <button
                          type="button"
                          className={styles.bandLink}
                          onClick={() => setShowArchive(true)}
                        >
                          {t("roleplay.band.readPrev", {
                            n: sceneNo - 1, defaultValue: `读第 ${sceneNo - 1} 场原文`,
                          })}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}

              {latestRecap && recapFolded && (
                <button
                  type="button"
                  className={styles.recapFolded}
                  onClick={() => setRecapFolded(false)}
                >
                  <span className={styles.recapTag}>
                    {t("roleplay.memory.kind.scene", { defaultValue: "前情" })}
                  </span>
                  <span className={styles.recapFoldedTitle}>{latestRecap.title}</span>
                  <div className={styles.spacer} />
                  <ChevronDown size={10} strokeWidth={2.4} />
                </button>
              )}
            </div>
          )}
          {(session?.turns.length ?? 0) === 0 && !isRunning && (
            <div className={styles.chatEmpty}>
              <div className={styles.chatEmptyTitle}>
                {t("roleplay.chatEmpty.title", { name: agent.name, defaultValue: `${agent.name}在这里，还没有人开口。` })}
              </div>
              <div className={styles.chatEmptyBody}>
                {isRestrictedPool
                  ? t("roleplay.chatEmpty.bodyPool", {
                      n: poolCount,
                      defaultValue: `用一个动作或一句台词起头。TA 只能接触知识池里的 ${poolCount} 条条目（加上当前对话者），不知道别的角色说过什么。`,
                    })
                  : t("roleplay.chatEmpty.body", {
                      n: boundCount,
                      defaultValue: `用一个动作或一句台词起头。TA 只知道你绑给 TA 的 ${boundCount} 项条目，不知道别的角色说过什么。`,
                    })}
              </div>
              <div className={styles.starters}>
                {["*我推开门。*", "「你还在等？」", "[从头开始]"].map((s) => (
                  <button key={s} type="button" className={styles.starter} onClick={() => setDraft(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {foldableAt > 0 && (
            <button type="button" className={styles.foldBar} onClick={toggleFold} aria-expanded={showAllTurns}>
              {showAllTurns
                ? <ChevronDown size={10} strokeWidth={2.4} />
                : <ChevronRight size={10} strokeWidth={2.4} />}
              {showAllTurns
                ? t("roleplay.fold.collapse", { defaultValue: "收起早前对话" })
                : t("roleplay.fold.show", { n: hiddenTurns, defaultValue: `更早的 ${hiddenTurns} 轮` })}
            </button>
          )}
          {(session?.turns ?? []).slice(foldAt).map((turn) => (
            <TurnBlock
              key={turn.index}
              turn={turn}
              avatarUrl={avatarUrl}
              isNarrator={agent.kind === "narrator"}
              memories={memoriesByTurn.get(turn.index)}
              recalled={recalledNames(session.contextTrace[turn.index]?.area ?? null)}
              onOpenArea={() => setShowMemory(true)}
              onRewind={
                rewindTo === null && turn.speaker === "author" && !isRunning && !compacting && queuePos < 0
                  && turn.index < (session?.turns.length ?? 0)
                  ? () => setRewindTo(turn.index)
                  : undefined
              }
              /* 确认长在**被选中的那一句下面**。它原先挂在稿面底部，而作者点的
                 那一句可能在几屏之上——那等于问了一个问题却没人看见。 */
              confirm={rewindTo === turn.index ? rewindConfirm : undefined}
              doomed={rewindTo !== null && turn.index > rewindTo}
              ledger={turn.speaker === "agent" ? (
                <TurnLedger
                  trace={session.contextTrace[turn.index]}
                  log={session.log[turn.index]}
                  boundPaths={effectiveBoundPaths}
                  traceOpen={openTrace === turn.index}
                  onToggleTrace={() => setOpenTrace(openTrace === turn.index ? null : turn.index)}
                  onRaiseBudget={raiseLoreBudget}
                  onOpenArea={() => setShowMemory(true)}
                  onUnbind={(path) => void unbindPath(path)}
                  onEditBindings={() => onEdit(jumpToTurn, "bindings")}
                  onGrantConfidant={agent.kind === "character" ? (dirPath, facetFile) => void grantConfidant(dirPath, facetFile) : undefined}
                  onRetry={
                    turn.index === (session?.turns.length ?? 0) && session?.lastJob && !isRunning
                      ? () => retry(agent.id)
                      : undefined
                  }
                />
              ) : undefined}
            />
          ))}

          {isRunning && (
            <div className={`${styles.agentTurn} ${agent.kind === "narrator" ? styles.narratorTurn : styles.characterTurn}`}>
              <div className={styles.streamHead}>
                {agent.kind === "narrator" ? (
                  <Feather size={14} strokeWidth={1.8} className={styles.narratorIcon} aria-hidden />
                ) : (
                  <span className={styles.turnAvatar} aria-hidden>
                    {avatarUrl ? <img src={avatarUrl} alt="" /> : avatarGlyph(agent.name)}
                  </span>
                )}
                <span className={styles.agentLabel}>{agent.name}</span>
                <span className={styles.streamDot} />
                <span className={styles.streamTime}>
                  {t("roleplay.generating", { s: seconds, defaultValue: `生成中 · ${seconds}s` })}
                </span>
              </div>
              {(session?.liveLog.length ?? 0) > 0 && (
                <AgentLog
                  log={session!.liveLog}
                  isRunning
                  compact
                  liveOutputText={session?.streaming}
                />
              )}
              <ScriptText text={session?.streaming ?? ""} caret />
            </div>
          )}

          {queuePos >= 0 && (
            <div className={styles.queueCard}>
              <span className={styles.spinner} />
              <span className={styles.queueText}>
                {t("roleplay.queue.waiting", { n: queuePos, defaultValue: `排队中 · 前面还有 ${queuePos} 个` })}
              </span>
              <span className={styles.queueHint}>
                {t("roleplay.queue.hint", { defaultValue: "同时最多 3 个 agent 生成" })}
              </span>
              <div className={styles.spacer} />
              <button type="button" className={styles.queueBtn} onClick={() => dequeue(agent.id)}>
                {t("roleplay.queue.cancel", { defaultValue: "取消排队" })}
              </button>
              <button type="button" className={styles.queueBtnAccent} onClick={() => promote(agent.id)}>
                {t("roleplay.queue.promote", { defaultValue: "插到最前" })}
              </button>
            </div>
          )}

          {/* 报错 = 这一轮没有回复。作者轮已经在 transcript 里了，所以「重试」是
              接着那一问再跑一次，不是重新说一遍话。 */}
          {/* 按停之后这一问仍孤零零留在 transcript 里，却没有回复——和报错的后果
              一样，所以通向同一个 retry。用比错误带更轻的一行：它不是出了问题，
              是作者自己按的。 */}
          {session?.stopped && !session.error && session.lastJob && !isRunning && !compacting && queuePos < 0 && (
            <div className={styles.stoppedBar}>
              <span className={styles.stoppedText}>
                {t("roleplay.stopped", { defaultValue: "已停止，这一问还没有回复" })}
              </span>
              <button
                type="button"
                className={styles.errorRetry}
                onClick={() => retry(agent.id)}
              >
                <RotateCw size={11} strokeWidth={2} />
                {t("roleplay.retry", { defaultValue: "重试" })}
              </button>
            </div>
          )}

          {session?.error && !isRunning && session.liveLog.some((e) => e.kind === "run-error") ? (
            <div className={styles.logLine}>
              <AgentLog
                log={session.liveLog}
                isRunning={false}
                compact
                defaultOpen
                onRetry={
                  session.lastJob && !compacting && queuePos < 0
                    ? () => retry(agent.id)
                    : undefined
                }
              />
            </div>
          ) : session?.error ? (
            <div className={styles.errorBar}>
              <span className={styles.errorText}>{session.error}</span>
              {session.lastJob && !isRunning && !compacting && queuePos < 0 && (
                <button
                  type="button"
                  className={styles.errorRetry}
                  onClick={() => retry(agent.id)}
                >
                  <RotateCw size={11} strokeWidth={2} />
                  {t("roleplay.retry", { defaultValue: "重试" })}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {/* 阻塞中的卡片：紧挨着输入框，因为它们是「现在轮到你」的东西。
          旁白改稿的确认卡就落在这里——没有它，旁白最重要的那条能力走不通。 */}
      {(approvals.length > 0 || roundLimits.length > 0 || truncations.length > 0) && (
        <div className={styles.approvals}>
          {approvals.map((p) => <ApprovalCard key={p.proposal.id} item={p} />)}
          {roundLimits.map((p) => <RoundLimitCard key={p.id} item={p} />)}
          {truncations.map((p) => <TruncationCard key={p.id} item={p} />)}
        </div>
      )}

      {/* ── 输入区 ── */}
      <div className={styles.composer}>
        <div className={styles.composerHead}>
          {agent.kind === "narrator" ? (
            <span className={styles.personaHint}>
              {t("roleplay.persona.narratorNote", { defaultValue: "旁白不扮演任何人 · 无身份" })}
            </span>
          ) : (
            <PersonaChip agent={agent} />
          )}
          <div className={styles.spacer} />
          {showSyntax ? (
            <button
              type="button"
              className={styles.syntaxToggle}
              onClick={() => { setShowSyntax(false); writePref("app:roleplaySyntaxSeen", "1"); }}
            >
              {t("roleplay.syntax.collapse", { defaultValue: "收起，只留一行" })}
            </button>
          ) : (
            <>
              {/* 收起态的那一行也是可点的：它是作者九成时间看得见的图例，
                  「要点得展开」等于把这个入口藏起来。 */}
              <span className={styles.syntaxRow}>
                {SYNTAX_ITEMS.map((item) => (
                  <button
                    key={item.kind}
                    type="button"
                    className={`${styles.syntaxChip} ${styles[item.style]}`}
                    onClick={() => applyKind(item.kind)}
                    title={applyHint(t(item.nameKey, { defaultValue: item.name }))}
                  >
                    {item.open}{t(item.nameKey, { defaultValue: item.name })}{item.close}
                  </button>
                ))}
              </span>
              <button type="button" className={styles.syntaxToggle} onClick={() => setShowSyntax(true)}>
                {t("roleplay.syntax.expand", { defaultValue: "展开" })}
              </button>
            </>
          )}
        </div>

        {showSyntax && (
          <div className={styles.syntaxCard}>
            <div className={styles.syntaxGrid}>
              {SYNTAX_ITEMS.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  className={styles.syntaxItem}
                  onClick={() => applyKind(item.kind)}
                  title={applyHint(t(item.nameKey, { defaultValue: item.name }))}
                >
                  <span className={styles.syntaxMark}>{item.mark || t("roleplay.syntax.bare", { defaultValue: "裸文本" })}</span>
                  <span className={styles.syntaxName}>{t(item.nameKey, { defaultValue: item.name })}</span>
                  <span className={styles.syntaxExample}>{item.example}</span>
                </button>
              ))}
            </div>
            {/* 引号只在这里说清楚。稿面上 `「」` 是正解，但它在中文输入法下不是
                一个键就能打出来的——不写这一行，作者只会看见最难打的那一种。 */}
            <p className={styles.syntaxNote}>
              {t("roleplay.syntax.clickNote", {
                defaultValue: "点任意一项，把输入框里光标所在的那一行改成这一类；「裸文本」是取消标记。",
              })}
              <br />
              {t("roleplay.syntax.quoteNote", {
                defaultValue: "台词的引号 「」 『』 “” \"\" 都认，但开合要同族。中文输入法下 Shift+' 出来的 “” 最省事。",
              })}
            </p>
          </div>
        )}

        {/* 附件行：这条消息**带着什么**（芯片）和这一场**怎么工作**（子代理）。
            原来只有一句「N 项引用」，删不掉任何一项——芯片本身就是删除入口。 */}
        <div className={styles.attachRow}>
          {/* 选区和 `@` 引用并排：两者都是「这条消息带着的材料」，拆成两行会
              读成两套互不相干的机制。 */}
          {quote ? (
            <button
              type="button"
              className={styles.attachChip}
              onClick={() => setDetached(true)}
              title={t("roleplay.composer.detachSelection", { defaultValue: "不附带选区" })}
            >
              {t("roleplay.composer.selectionChip", {
                n: quote.length, defaultValue: `选区 ${quote.length} 字`,
              })}
              <X size={10} strokeWidth={2} />
            </button>
          ) : selection ? (
            <button
              type="button"
              className={styles.attachGhost}
              onClick={() => setDetached(false)}
            >
              + {t("roleplay.composer.selectionChip", {
                n: selection.length, defaultValue: `选区 ${selection.length} 字`,
              })}
            </button>
          ) : null}
          {refs.map((r) => {
            const key = attachedKey(r);
            const label = r.kind === "lore" ? r.entity.name : r.file.name;
            // 悄悄发一张缩过的图，作者事后无从解释模型为什么看不清截图里的
            // 小字——chip 是他们唯一会看的地方。
            const remove = t("roleplay.composer.removeRef", { defaultValue: "移除这项引用" });
            const shrunk = r.kind === "image" && r.downscaled
              ? t("roleplay.composer.imageDownscaled", {
                  defaultValue: "已缩小以适应发送上限（{{detail}}）",
                  detail: downscaleNote(r.downscaled),
                })
              : null;
            return (
              <button
                key={key}
                type="button"
                className={styles.attachChip}
                onClick={() => setRefs((prev) => prev.filter((x) => attachedKey(x) !== key))}
                title={shrunk ? `${shrunk} · ${remove}` : remove}
              >
                {/* 图片是唯一一种代价看不出名字的附件——标出它是什么。 */}
                {r.kind === "image" && (refThumbs[r.file.path]
                  ? <img className={styles.attachThumb} src={refThumbs[r.file.path]} alt="" />
                  : <ImageIcon size={10} strokeWidth={2} />)}
                {r.kind === "text" && <FileText size={10} strokeWidth={2} />}
                @{label}
                <X size={10} strokeWidth={2} />
              </button>
            );
          })}
          {/* `@` 才是机制本身，这个按钮只是替作者敲它——它存在是为了让作者
              发现 `@` 能用，而不是为了取代它。一个而不是三个（设计稿 02g
              屏 1c）：拆成三个换来的只是选择器本来就有的分组。 */}
          <button
            type="button"
            className={styles.attachGhost}
            onClick={() => openMentionFor()}
            disabled={candidates.length === 0}
          >
            + {t("roleplay.composer.addRef", { defaultValue: "引用" })}
          </button>

          {/* 设计稿 02g 屏 1c 的行文法，这里同样成立：间隔左边是**这条消息带
              着什么**（有框、带 ×），右边是**这一场怎么工作**（无框）。 */}
          <span className={styles.attachSpacer} />
          {/* 屏 1z §4：这里原来是六个方框，换成一个词之后左边全留给这一位
              自己的材料。每位 agent 各传各的 disabled 集，词后面点的名跟着
              当前这位变——比六个方框更能看出「这是这一位的设置」。没有状态
              记忆：扮演根本不走那条路。 */}
          <span className={styles.attachSession}>
            <CapabilityMenu
              disabled={disabledSubs}
              onToggle={(kind) => toggleSubAgent(agent.id, kind)}
            />
          </span>
        </div>

        {refError && <div className={styles.refError}>{refError}</div>}

        <div className={styles.inputBox}>
          <div className={styles.inputStack}>
            {!composing && <ComposerMirror text={draft} innerRef={mirrorRef} />}
            <textarea
              ref={taRef}
              className={`${styles.textarea} ${composing ? styles.textareaVisible : ""}`}
              value={draft}
              rows={3}
              placeholder={
                agent.kind === "narrator"
                  ? t("roleplay.composer.narratorPlaceholder", { defaultValue: "和旁白讨论情节，或让它把某段互动整理进正文…" })
                  : t("roleplay.composer.placeholder", { defaultValue: "说一句台词，或写一个动作…" })
              }
              onChange={(e) => {
                // 选区终点定位这次改动（撤销恢复的字可能保持选中），起点是作者在打的位置。
                setDraft(e.target.value, e.target.selectionEnd);
                mention.sync(e.target.value, e.target.selectionStart);
              }}
              onKeyDown={onKeyDown}
              onContextMenu={snippetSave.onTextareaContextMenu}
              onCompositionStart={() => { setComposing(true); ime.imeProps.onCompositionStart(); }}
              onCompositionEnd={() => { setComposing(false); ime.imeProps.onCompositionEnd(); }}
              onScroll={() => {
                syncMirror();
              }}
            />
          </div>

          {mentionSearch.open && (
            <MentionPicker
              anchorRef={taRef}
              mention={mention}
              search={mentionSearch}
              projectPath={projectPath}
              usedKeys={refKeys}
              preferAbove
              noteFor={(item) => (item.type === "lore" && resident.has(item.entity.dirPath)
                ? t("roleplay.composer.refResident", { defaultValue: "已常驻" })
                : null)}
              onPick={(item) => void handlePickMention(item)}
            />
          )}

          <div className={styles.inputFoot}>
            {/* 插入而不是发送：片段是个开头，作者补完再发。 */}
            <SnippetPicker
              value={draft}
              onInsert={setDraft}
              onAfterInsert={() => requestAnimationFrame(() => {
                const el = taRef.current;
                if (!el) return;
                el.focus();
                el.setSelectionRange(el.value.length, el.value.length);
                el.scrollTop = el.scrollHeight;
              })}
            />
            <ContextRing key={agent.id} context={context} entryTerm={terms.entry}
              preflight={session?.history ? null : preflightBar}
              compacting={compacting} busy={isRunning || queuePos >= 0}
              contextVersion={contextVersion} onCompact={() => void compactNow(agent.id)} />
            <span className={styles.kbd}>{t("roleplay.composer.newline", { defaultValue: "⇧↵ 换行" })}</span>
            <div className={styles.spacer} />
            {isRunning && (
              <button type="button" className={styles.stopBtn} onClick={() => stop(agent.id)}>
                {t("roleplay.composer.stop", { defaultValue: "停止生成" })}
              </button>
            )}
            <button
              type="button"
              className={styles.sendBtn}
              onClick={doSend}
              disabled={!canSend}
              aria-label={t("roleplay.composer.send", { defaultValue: "发送" })}
              title={t("roleplay.composer.send", { defaultValue: "发送" })}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          </div>
        </div>
      </div>
      {dragging && (
        <div className={styles.dropOverlay} aria-hidden>
          <div className={styles.dropBadge}>
            <Upload size={18} strokeWidth={1.8} />
            <div className={styles.dropTitle}>
              {t("ai.chat.dropOverlayTitle", { defaultValue: "松开以附加文件" })}
            </div>
            <div className={styles.dropHint}>
              {t("ai.chat.dropOverlayHint", { defaultValue: "支持 PNG、JPEG、WebP、GIF 图片与 TXT 文本文件" })}
            </div>
          </div>
        </div>
      )}
      </div>
      {compactInspector && showMemory && (
        <button
          type="button"
          className={styles.sideScrim}
          aria-label={t("common.close", { defaultValue: "关闭" })}
          onClick={() => setShowMemory(false)}
        />
      )}
      {showArchive && archives.length > 0 && (
        <ArchiveViewer
          scenes={archives}
          agentName={agent.name}
          onClose={() => setShowArchive(false)}
        />
      )}

      {showMemory && (
        <MemoryPanel agentId={agent.id} onClose={() => setShowMemory(false)} onJump={jumpToTurn} />
      )}
      {/* 右键 → 存为片段 的菜单与命名浮层。 */}
      {snippetSave.node}
    </div>
  );
}

/** 「我此刻是」——作者的身份，全局设置，每个 agent 都看得到。 */
/**
 * 「我此刻是谁」。
 *
 * 两级：全局一个，每个 agent 可以覆盖——作者不一定用同一个身份面对所有角色，
 * 对甲是「桐谷萤」，对乙可能是「一个陌生人」。`runJob` 一直读的就是
 * `agent.authorPersona ?? 全局`，这里只是把入口补上。
 *
 * 菜单顶部先选**作用域**再选人，而不是让两级挤在一张列表里：「这一次改的是
 * 谁」是作者按下之前必须知道的事，事后从高亮上反推太晚了。
 */
function PersonaChip({ agent }: { agent: RoleplayAgent }) {
  const { t } = useTranslation();
  const authorPersona = useRoleplayStore((s) => s.authorPersona);
  const setAuthorPersona = useRoleplayStore((s) => s.setAuthorPersona);
  const setAgentPersona = useRoleplayStore((s) => s.setAgentPersona);
  const loreIndex = useLoreStore((s) => s.index);
  const [open, setOpen] = useState(false);
  const overridden = agent.authorPersona !== null;
  const [scopeAgent, setScopeAgent] = useState(overridden);
  /** 正在写「自定义身份」。菜单换成一个表单，而不是在列表底下再挤一个输入框。 */
  const [custom, setCustom] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  // 打开时把作用域重置成当前实际生效的那一档，而不是留着上次的选择。
  // 自定义身份的草稿一并丢掉：留着上一次没确认的半句话，比空着更让人困惑。
  useEffect(() => { if (open) { setScopeAgent(overridden); setCustom(null); } }, [open, overridden]);

  const characters = Object.values(loreIndex).flat();
  /** 实际生效的那一个——和 runJob 的取法必须一致。 */
  const effective = agent.authorPersona ?? authorPersona;
  /** 正在被编辑的那一档（可能不是生效的那一档）。 */
  const editing = scopeAgent ? (agent.authorPersona ?? authorPersona) : authorPersona;

  const nameOf = (p: AuthorPersona) => p.mode === "none"
    ? t("roleplay.persona.none", { defaultValue: "导演" })
    : p.mode === "stranger"
      ? t("roleplay.persona.stranger", { defaultValue: "陌生人" })
      : p.mode === "prompt"
        ? t("roleplay.persona.custom", { defaultValue: "自定义身份" })
        : characters.find((e) => e.dirPath === p.dirPath)?.name
          ?? t("roleplay.persona.none", { defaultValue: "导演" });

  const apply = (p: AuthorPersona) => {
    if (scopeAgent) void setAgentPersona(agent.id, p);
    else void setAuthorPersona(p);
    setOpen(false);
  };

  return (
    <div className={styles.personaWrap} ref={ref}>
      <span className={styles.personaLabel}>{t("roleplay.persona.iam", { defaultValue: "我此刻是" })}</span>
      <button type="button" className={styles.personaChip} onClick={() => setOpen((v) => !v)}>
        {nameOf(effective)}
        {/* 只在被覆盖时出现：没有覆盖是常态，常态不需要标记。 */}
        {overridden && (
          <span className={styles.personaOnly}>
            {t("roleplay.persona.onlyHere", { defaultValue: "仅此角色" })}
          </span>
        )}
        <ChevronDown size={8} strokeWidth={2.6} />
      </button>
      {open && (
        <div className={styles.personaMenu}>
          <div className={styles.personaScope}>
            <button
              type="button"
              className={`${styles.scopeTab} ${!scopeAgent ? styles.scopeTabOn : ""}`}
              onClick={() => setScopeAgent(false)}
            >
              {t("roleplay.persona.scopeAll", { defaultValue: "全部对话" })}
            </button>
            <button
              type="button"
              className={`${styles.scopeTab} ${scopeAgent ? styles.scopeTabOn : ""}`}
              onClick={() => setScopeAgent(true)}
            >
              {t("roleplay.persona.scopeOne", { name: agent.name, defaultValue: `只对 ${agent.name}` })}
            </button>
          </div>
          {custom !== null ? (
            <div className={styles.personaForm}>
              <div className={styles.personaFormLead}>
                {t("roleplay.persona.customLead", {
                  defaultValue: "一句话说清你是谁。知识库里没有这个人时用它。",
                })}
              </div>
              <textarea
                className={styles.personaInput}
                value={custom}
                autoFocus
                placeholder={t("roleplay.persona.customPlaceholder", {
                  defaultValue: "例如：一个刚进城的行脚商，谁也不认识。",
                })}
                onChange={(e) => setCustom(e.target.value)}
                onKeyDown={(e) => {
                  // ⌘/Ctrl+Enter 确认；单独的 Enter 留给换行，身份可能不止一行。
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && custom.trim()) {
                    apply({ mode: "prompt", dirPath: null, prompt: custom.trim() });
                  }
                  if (e.key === "Escape") { e.stopPropagation(); setCustom(null); }
                }}
              />
              <div className={styles.personaFormFoot}>
                <button type="button" className={styles.personaGhost} onClick={() => setCustom(null)}>
                  {t("common.cancel", { defaultValue: "取消" })}
                </button>
                <button
                  type="button"
                  className={styles.personaPrimary}
                  disabled={!custom.trim()}
                  onClick={() => apply({ mode: "prompt", dirPath: null, prompt: custom.trim() })}
                >
                  {t("roleplay.persona.customSave", { defaultValue: "确认" })}
                </button>
              </div>
            </div>
          ) : (
          <>
            <button
              type="button"
              className={`${styles.personaItem} ${editing.mode === "none" ? styles.personaItemActive : ""}`}
              onClick={() => apply({ mode: "none", dirPath: null, prompt: "" })}
            >
              <span className={styles.radio} />
              {t("roleplay.persona.none", { defaultValue: "导演" })}
              <span className={styles.personaNote}>
                {t("roleplay.persona.noneHint", { defaultValue: "你不在戏里，写场面和指令" })}
              </span>
            </button>
            {/* 「陌生人」是改动之前「不设定」的行为：作者**在戏里**，只是角色还
                不知道他是谁。它和导演是两件事——导演出戏，陌生人在场。 */}
            <button
              type="button"
              className={`${styles.personaItem} ${editing.mode === "stranger" ? styles.personaItemActive : ""}`}
              onClick={() => apply({ mode: "stranger", dirPath: null, prompt: "" })}
            >
              <span className={styles.radio} />
              {t("roleplay.persona.stranger", { defaultValue: "陌生人" })}
              <span className={styles.personaNote}>
                {t("roleplay.persona.strangerHint", { defaultValue: "你在戏里，角色还不认识你" })}
              </span>
            </button>
            {/* 自定义身份：不是每个「我此刻是」都在知识库里——试写和跑团里，作者
                常常是一个还没建条目的人。点开是一个表单，不是立刻生效。 */}
            <button
              type="button"
              className={`${styles.personaItem} ${editing.mode === "prompt" ? styles.personaItemActive : ""}`}
              onClick={() => setCustom(editing.mode === "prompt" ? editing.prompt : "")}
            >
              <span className={styles.radio} />
              {t("roleplay.persona.custom", { defaultValue: "自定义身份" })}
              <span className={styles.personaNote}>
                {editing.mode === "prompt" && editing.prompt.trim()
                  ? editing.prompt.trim().slice(0, 18)
                  : t("roleplay.persona.customHint", { defaultValue: "知识库里没有的人" })}
              </span>
            </button>
            {characters.map((e) => (
              <button
                key={e.dirPath}
                type="button"
                className={`${styles.personaItem} ${editing.dirPath === e.dirPath ? styles.personaItemActive : ""}`}
                onClick={() => apply({ mode: "lore", dirPath: e.dirPath, prompt: "" })}
              >
                <span className={styles.radio} />
                {e.name}
              </button>
            ))}
            {/* 撤销覆盖的入口就在做出覆盖的地方——和模型选择器的「跟随全局设置」
                同一条道理（§2.14）。 */}
            {overridden && (
              <button
                type="button"
                className={styles.personaFollow}
                onClick={() => { void setAgentPersona(agent.id, null); setOpen(false); }}
              >
                {t("roleplay.persona.follow", {
                  name: nameOf(authorPersona),
                  defaultValue: `跟随全局设置（${nameOf(authorPersona)}）`,
                })}
              </button>
            )}
          </>
          )}
        </div>
      )}
    </div>
  );
}
