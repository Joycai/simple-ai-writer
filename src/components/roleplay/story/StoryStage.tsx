import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, BookMarked, Clapperboard, Compass, Eye, Feather, RefreshCw, RotateCcw, Sliders, Sparkles } from "lucide-react";
import { avatarGlyph } from "../../../lib/roleplay/model";
import { isSceneEditable, type StoryCastMember, type StoryDirectorPlan, type StoryScene, type StoryTurn, type TimelineNode } from "../../../lib/roleplay/story/model";
import { currentPresentCastIds } from "../../../lib/roleplay/story/transcript";
import type { TurnContextTrace } from "../../../lib/roleplay/trace";
import { ScriptText } from "../ScriptText";
import { TraceToggle } from "../TurnTrace";
import styles from "./StoryStage.module.css";

export function StoryStage({
  scene,
  node,
  cast,
  turns,
  runningActorId,
  streamingText,
  directorBusy = "idle",
  directorStreamingText = "",
  directorPlan = null,
  error,
  busy = false,
  staleCastIds,
  tracesByActor,
  activeTraceKey,
  drawerOpen,
  drawerTab,
  narratorPendingCount = 0,
  highlightTurn,
  onSelectTrace,
  onRefreshActorContext,
  onRewindTurn,
  onDismissStaleUpstream,
  onOpenDrawer,
  composer,
}: {
  scene: StoryScene;
  node: TimelineNode | null;
  cast: readonly StoryCastMember[];
  turns: readonly StoryTurn[];
  runningActorId: string | null;
  streamingText: string;
  directorBusy?: "idle" | "planning" | "narrating" | "transitioning";
  directorStreamingText?: string;
  directorPlan?: StoryDirectorPlan | null;
  error: string | null;
  busy?: boolean;
  staleCastIds: readonly string[];
  tracesByActor: Record<string, Record<number, TurnContextTrace>>;
  activeTraceKey: { castId: string; turnIndex: number } | null;
  drawerOpen: boolean;
  drawerTab: "director" | "notebook" | "trace" | "narrator";
  narratorPendingCount?: number;
  highlightTurn: { turn: number; nonce: number } | null;
  onSelectTrace: (castId: string, turnIndex: number) => void;
  onRefreshActorContext: (castId: string) => void;
  onRewindTurn?: (turnIndex: number) => void;
  onDismissStaleUpstream?: () => void;
  onOpenDrawer: (tab: "director" | "notebook" | "trace" | "narrator") => void;
  composer: React.ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const listSep = i18n.language.startsWith("zh") ? "、" : ", ";
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const castById = useMemo(() => new Map(cast.map((c) => [c.id, c] as const)), [cast]);
  const turnActorNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const turn of turns) {
      if (turn.actorId && turn.actorName) map.set(turn.actorId, turn.actorName);
    }
    return map;
  }, [turns]);
  const resolveActorName = (id: string) => castById.get(id)?.name ?? turnActorNames.get(id) ?? id;
  const presentIds = useMemo(
    () => currentPresentCastIds(scene.castIds, turns).filter((id) => castById.has(id)),
    [scene.castIds, turns, castById],
  );
  const runningActor = runningActorId ? castById.get(runningActorId) : null;
  const directorNarrating = directorBusy === "narrating" || directorBusy === "transitioning";
  const directorActive = directorBusy !== "idle" || directorPlan?.status === "running";
  const anyGenerating = Boolean(runningActorId) || directorActive;
  const readOnly = !isSceneEditable(scene.status);

  useEffect(() => {
    if (highlightTurn === null) return;
    nearBottomRef.current = false;
    const el = scrollRef.current?.querySelector(`[data-turn-index="${highlightTurn.turn}"]`);
    if (el instanceof HTMLElement) {
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
  }, [highlightTurn]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
  }, [scene.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [streamingText, directorStreamingText, turns.length, runningActorId, directorBusy]);

  return (
    <section className={styles.stage}>
      <header className={styles.band}>
        <div className={styles.bandLeft}>
          {node && <span className={styles.nodeBadge}>{node.label}</span>}
          <h2 className={styles.sceneTitle}>{scene.title}</h2>
          <span className={styles.presentMeta}>
            {presentIds.length > 0
              ? presentIds.map((id) => castById.get(id)?.name ?? id).join(" · ")
              : t("roleplay.story.stage.noPresent", { defaultValue: "暂无在场角色" })}
          </span>
        </div>
        <div className={styles.bandActions}>
          <button
            type="button"
            aria-pressed={drawerOpen && drawerTab === "director"}
            className={`${styles.drawerBtn} ${drawerOpen && drawerTab === "director" ? styles.drawerBtnOn : ""}`}
            onClick={() => onOpenDrawer("director")}
          >
            <Sliders size={13} />
            {t("roleplay.story.drawer.director", { defaultValue: "导演与进度" })}
          </button>
          <button
            type="button"
            aria-pressed={drawerOpen && drawerTab === "notebook"}
            className={`${styles.drawerBtn} ${drawerOpen && drawerTab === "notebook" ? styles.drawerBtnOn : ""}`}
            onClick={() => onOpenDrawer("notebook")}
          >
            <BookMarked size={13} />
            {t("roleplay.memory.open")}
          </button>
          <button
            type="button"
            aria-pressed={drawerOpen && drawerTab === "trace"}
            className={`${styles.drawerBtn} ${drawerOpen && drawerTab === "trace" ? styles.drawerBtnOn : ""}`}
            onClick={() => onOpenDrawer("trace")}
          >
            <Compass size={13} />
            {t("roleplay.story.drawer.trace", { defaultValue: "取材追溯" })}
          </button>
          <button
            type="button"
            aria-pressed={drawerOpen && drawerTab === "narrator"}
            className={`${styles.drawerBtn} ${drawerOpen && drawerTab === "narrator" ? styles.drawerBtnOn : ""}`}
            onClick={() => onOpenDrawer("narrator")}
          >
            <Feather size={13} />
            {t("roleplay.story.drawer.narrator", { defaultValue: "故事旁白" })}
            {narratorPendingCount > 0 && <span className={styles.pendingDot}>{narratorPendingCount}</span>}
          </button>
        </div>
      </header>

      {readOnly && (
        <div className={styles.upstreamBanner} role="status">
          <span className={styles.upstreamText}>
            <AlertTriangle size={13} />
            {scene.status === "settled"
              ? t("roleplay.story.stage.settledReadonly", { defaultValue: "本场已结算，可回看记录。要继续故事，请进入下一场。" })
              : t("roleplay.story.stage.discardedReadonly", { defaultValue: "本场已作废，仅供只读回看。" })}
          </span>
        </div>
      )}

      {scene.staleUpstream && (
        <div className={styles.upstreamBanner}>
          <span className={styles.upstreamText}>
            <AlertTriangle size={13} />
            {t("roleplay.story.stage.staleUpstream", {
              defaultValue: "上游时间线节点已结算新场景，本场原有记忆与转录未被静默覆盖。",
            })}
          </span>
          {onDismissStaleUpstream && (
            <button
              type="button"
              className={styles.staleBtn}
              disabled={anyGenerating || busy}
              onClick={onDismissStaleUpstream}
            >
              {t("roleplay.story.stage.dismissUpstream", { defaultValue: "知道了" })}
            </button>
          )}
        </div>
      )}

      {!drawerOpen && !readOnly && directorPlan && directorPlan.status !== "completed" && (() => {
        const countable = directorPlan.beats.filter((b) => b.status !== "skipped");
        const doneCount = countable.filter((b) => b.status === "done").length;
        const activeBeat = directorPlan.beats.find((b) => b.status === "active" || b.status === "blocked-player");
        const bannerText =
          directorPlan.status === "draft"
            ? t("roleplay.story.stage.planDraftBanner", {
                n: countable.length,
                defaultValue: `导演已拟好推进方案（${countable.length} 步），等待确认`,
              })
            : directorPlan.status === "running"
              ? t("roleplay.story.stage.planRunningBanner", {
                  done: doneCount,
                  total: countable.length,
                  beat: activeBeat?.title ?? "",
                  defaultValue: activeBeat?.title
                    ? `导演正在推进（${doneCount}/${countable.length}）：${activeBeat.title}`
                    : `导演正在推进（${doneCount}/${countable.length}）`,
                })
              : t("roleplay.story.stage.planPausedBanner", {
                  done: doneCount,
                  total: countable.length,
                  defaultValue: `推进进度已暂停（${doneCount}/${countable.length}）`,
                });
        return (
          <div className={styles.directorProgressBar}>
            <span className={styles.directorProgressText}>
              <Clapperboard size={12} />
              {bannerText}
            </span>
            <button
              type="button"
              className={styles.staleBtn}
              onClick={() => onOpenDrawer("director")}
            >
              {t("roleplay.story.stage.openDirectorProgress", { defaultValue: "展开进度" })}
            </button>
          </div>
        );
      })()}

      {staleCastIds.length > 0 && (
        <div className={styles.staleBanner}>
          <span>
            {t("roleplay.story.stage.contextStale", {
              names: staleCastIds.map((id) => resolveActorName(id)).join(listSep),
              defaultValue: `背景或角色资料已改动：${staleCastIds.map((id) => resolveActorName(id)).join(listSep)}`,
            })}
          </span>
          <div className={styles.staleActions}>
            {staleCastIds.map((id) => (
              <button
                key={id}
                type="button"
                className={styles.staleBtn}
                disabled={anyGenerating || readOnly || busy}
                onClick={() => onRefreshActorContext(id)}
              >
                <RefreshCw size={11} />
                {t("roleplay.story.stage.refreshActor", {
                  name: resolveActorName(id),
                  defaultValue: `刷新 ${resolveActorName(id)}`,
                })}
              </button>
            ))}
          </div>
        </div>
      )}

      {error && (
        <div className={styles.errorBar} role="alert">
          {error}
        </div>
      )}

      <div
        className={styles.scroll}
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
        }}
      >
        <div className={styles.manuscript}>
          {scene.premise.trim() && (
            <div className={styles.premiseBox}>
              <span className={styles.premiseTag}>
                {t("roleplay.story.stage.premiseTag", { defaultValue: "本场前提" })}
              </span>
              <p className={styles.premiseText}>{scene.premise}</p>
            </div>
          )}

          {turns.length === 0 && !runningActor && !directorNarrating && (
            <div className={styles.emptyScene}>
              <Sparkles size={18} className={styles.emptyIcon} />
              <p className={styles.emptyTitle}>
                {t("roleplay.story.stage.emptyTitle", { defaultValue: "这一场还没有开演。" })}
              </p>
              <p className={styles.emptyHint}>
                {t("roleplay.story.stage.emptyHint", {
                  defaultValue: "先在左侧勾选本场在场角色，再以导演指令、玩家角色或接管任一角色写下第一笔。",
                })}
              </p>
            </div>
          )}

          {turns.map((turn) => {
            if (turn.kind === "system") {
              return (
                <div key={turn.index} data-turn-index={turn.index} className={styles.systemRow}>
                  <span className={styles.systemLine} />
                  <span className={styles.systemText}>{turn.text}</span>
                  <span className={styles.systemLine} />
                </div>
              );
            }

            const isPrivate = turn.visibility !== "public";
            const visNames = isPrivate
              ? (turn.visibility as { only: string[] }).only.map((id) => resolveActorName(id)).join(listSep)
              : "";
            const isDirector = turn.kind === "director";
            const isAiDirector = isDirector && turn.controlledBy === "agent";
            const isTakeover = turn.kind === "dialogue" && turn.controlledBy === "author"
              && Boolean(turn.actorId && castById.get(turn.actorId)?.control === "agent");
            const isAi = turn.kind === "dialogue" && turn.controlledBy === "agent";
            const trace = turn.actorId && isAi
              ? tracesByActor[turn.actorId]?.[turn.index]
              : undefined;
            const traceOpen = Boolean(
              drawerOpen
              && drawerTab === "trace"
              && activeTraceKey
              && turn.actorId === activeTraceKey.castId
              && turn.index === activeTraceKey.turnIndex,
            );
            const targetNames = (turn.targetActorIds ?? [])
              .map((id) => resolveActorName(id))
              .filter(Boolean);

            return (
              <article
                key={turn.index}
                data-turn-index={turn.index}
                className={[
                  styles.turn,
                  isDirector ? styles.turnDirector : "",
                  isTakeover ? styles.turnTakeover : "",
                  isPrivate ? styles.turnPrivate : "",
                  highlightTurn?.turn === turn.index ? styles.turnHighlight : "",
                ].filter(Boolean).join(" ")}
              >
                <div className={styles.turnHead}>
                  {!isDirector && (
                    <span className={`${styles.avatar} ${turn.controlledBy === "author" ? styles.avatarAuthor : ""}`}>
                      {avatarGlyph(turn.actorName || "?")}
                    </span>
                  )}
                  <span className={styles.speakerName}>
                    {isDirector ? t("roleplay.persona.none") : turn.actorName}
                  </span>
                  {isAiDirector && (
                    <span className={styles.aiDirectorBadge}>
                      {t("roleplay.story.stage.aiDirectorBadge", { defaultValue: "AI" })}
                    </span>
                  )}
                  {targetNames.length > 0 && (
                    <span className={styles.targetTag}>→ {targetNames.join(listSep)}</span>
                  )}
                  {isTakeover && (
                    <span className={styles.takeoverBadge}>
                      {t("roleplay.story.stage.takeoverBadge", { defaultValue: "作者代演" })}
                    </span>
                  )}
                  {isPrivate && (
                    <span className={styles.privateBadge}>
                      <Eye size={10} />
                      {t("roleplay.story.stage.privateTo", { names: visNames, defaultValue: `仅 ${visNames} 可见` })}
                    </span>
                  )}
                  <span className={styles.spacer} />
                  {onRewindTurn && !anyGenerating && !readOnly && !busy && (
                    <button
                      type="button"
                      className={styles.rewindBtn}
                      onClick={() => onRewindTurn(turn.index)}
                      aria-label={t("roleplay.story.stage.rewindBefore", { defaultValue: "回退到此轮之前" })}
                      title={t("roleplay.story.stage.rewindBefore", { defaultValue: "回退到此轮之前" })}
                    >
                      <RotateCcw size={11} />
                    </button>
                  )}
                  <span className={styles.turnNo}>#{turn.index}</span>
                </div>

                <div className={styles.turnBody}>
                  <ScriptText text={turn.text} />
                </div>

                {isAi && turn.actorId && (
                  <div className={styles.traceRow}>
                    <TraceToggle
                      trace={trace}
                      open={traceOpen}
                      onToggle={() => onSelectTrace(turn.actorId!, turn.index)}
                    />
                  </div>
                )}
              </article>
            );
          })}

          {runningActor && (
            <article className={`${styles.turn} ${styles.turnStreaming}`}>
              <div className={styles.turnHead}>
                <span className={styles.avatar}>{avatarGlyph(runningActor.name)}</span>
                <span className={styles.speakerName}>{runningActor.name}</span>
                <span className={styles.streamingTag}>
                  {t("roleplay.roster.generating")}
                </span>
              </div>
              <div className={styles.turnBody}>
                {streamingText ? <ScriptText text={streamingText} /> : <span className={styles.caretPulse}>…</span>}
              </div>
            </article>
          )}

          {directorNarrating && (
            <article className={`${styles.turn} ${styles.turnDirector} ${styles.turnStreaming}`}>
              <div className={styles.turnHead}>
                <span className={styles.speakerName}>{t("roleplay.persona.none")}</span>
                <span className={styles.aiDirectorBadge}>
                  {t("roleplay.story.stage.aiDirectorBadge", { defaultValue: "AI" })}
                </span>
                <span className={styles.streamingTag}>
                  {directorBusy === "transitioning"
                    ? t("roleplay.story.director.busyTransition", { defaultValue: "撰写转场…" })
                    : t("roleplay.story.director.busyNarrating", { defaultValue: "撰写旁白…" })}
                </span>
              </div>
              <div className={styles.turnBody}>
                {directorStreamingText ? <ScriptText text={directorStreamingText} /> : <span className={styles.caretPulse}>…</span>}
              </div>
            </article>
          )}
        </div>
      </div>

      <div className={styles.composerWrap}>{composer}</div>
    </section>
  );
}
