import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, CornerUpLeft, Feather, NotebookPen, RotateCw, Undo2, UserRound } from "lucide-react";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { type ArchivedScene } from "../../lib/roleplay/store";
import { currentSceneNo } from "../../lib/roleplay/scene";
import { AgentLog } from "../ai/AgentLog";
import type { AgentEvent } from "../../lib/agent/events";
import { recalledNames, type TurnContextTrace } from "../../lib/roleplay/trace";
import { TraceBody, TraceToggle } from "./TurnTrace";
import trace_ from "./TurnTrace.module.css";
import { ScriptText } from "./ScriptText";
import { avatarGlyph } from "../../lib/roleplay/model";
import type { MemoryRecord, RoleplayAgent, SceneTurn } from "../../lib/roleplay/model";
import styles from "./RoleplayChat.module.css";
import type { RoleplayDraft } from "./useRoleplayDraft";
import type { RoleplayChatContext } from "./useRoleplayChatContext";
import type { useRoleplayNavigation } from "./useRoleplayNavigation";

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

export function RoleplayTranscript({
  agent, chat, navigation, editor, archives, onOpenMemory, onOpenArchive, onEditBindings,
}: {
  agent: RoleplayAgent;
  chat: RoleplayChatContext;
  navigation: ReturnType<typeof useRoleplayNavigation>;
  editor: Pick<RoleplayDraft, "setDraft" | "restoreDraft">;
  archives: ArchivedScene[];
  onOpenMemory: () => void;
  onOpenArchive: () => void;
  onEditBindings: () => void;
}) {
  const { scrollRef, foldAt, foldableAt, hiddenTurns, showAllTurns, toggleFold } = navigation;
  const { setDraft, restoreDraft } = editor;
  const {
    avatarUrl, boundCount, poolCount, isRestrictedPool, effectiveBoundPaths, grantConfidant, unbindPath, raiseLoreBudget,
  } = chat;
  const { t } = useTranslation();
  const session = useRoleplayStore((s) => s.sessions[agent.id]);
  const isRunning = useRoleplayStore((s) => s.running.includes(agent.id));
  const queuePos = useRoleplayStore((s) => s.queue.findIndex((j) => j.agentId === agent.id));
  const retry = useRoleplayStore((s) => s.retry);
  const rewind = useRoleplayStore((s) => s.rewind);
  const dequeue = useRoleplayStore((s) => s.dequeue);
  const promote = useRoleplayStore((s) => s.promote);
  const compacting = useRoleplayStore((s) => s.compacting.includes(agent.id));
  const [openTrace, setOpenTrace] = useState<number | null>(null);
  const [seconds, setSeconds] = useState(0);
  // 「第 N 场」＝**最大编号 + 1**，不是归档数 + 1（同 AgentComposer 的注释）：
  // 记忆里写的场号走 `peekNextArchiveNo`，稿面必须说同一个数。
  const sceneNo = currentSceneNo(archives.map((a) => a.no));
  const [recapFolded, setRecapFolded] = useState(false);
  /** 待确认的回退目标轮号。回退会撤销记录，所以要问一次。 */
  const [rewindTo, setRewindTo] = useState<number | null>(null);
  const rewindBarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isRunning) { setSeconds(0); return; }
    const started = Date.now();
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);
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
            restoreDraft(text);
          });
        }}
      >
        {t("roleplay.rewind.go", { defaultValue: "回退" })}
      </button>
    </div>
  );

  return (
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
                  onClick={onOpenArchive}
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
                  <button type="button" className={styles.bandLink} onClick={onOpenMemory}>
                    {t("roleplay.band.editRecap", { defaultValue: "改这份前情" })}
                  </button>
                  {archives.length > 0 && (
                    <>
                      <span className={styles.recapSep} />
                      <button
                        type="button"
                        className={styles.bandLink}
                        onClick={onOpenArchive}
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
            onOpenArea={onOpenMemory}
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
                onOpenArea={onOpenMemory}
                onUnbind={(path) => void unbindPath(path)}
                onEditBindings={onEditBindings}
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
  );
}
