import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Pause, Play, RotateCcw, RotateCw, Square } from "lucide-react";
import { Select } from "../../src/components/common/Select";
import { applyThemeId } from "../../src/lib/theme/scheme";
import { themes } from "./fixtures";
import {
  applyScenarioToFrame,
  CHAT_SIMPLE_SETTLED,
  CHAT_SIMULATION,
  CONSISTENCY_FINDINGS,
  CONSISTENCY_SIMULATION,
  GENERATE_SIMULATION,
  PARALLEL_DRAFTS,
  ROLEPLAY_SIMULATION,
  type DensityMode,
  type GenerateSubMode,
  type ParallelModelDraft,
  type ReceiptMode,
  type RunScenario,
  type StepStatus,
  type SurfaceId,
  type SurfaceSimulation,
  type TraceChange,
  type TraceFrame,
  type TraceStep,
} from "./executionTraceFixtures";
import "./execution-trace.css";

function formatTk(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 100 || Number.isInteger(k) ? Math.round(k) : k.toFixed(1)}k`;
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function formatLiveClock(sec: number): string {
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function StatusMarker({ status }: { status: StepStatus }) {
  if (status === "running") return <span className="et-spinner" aria-hidden="true" />;
  return <span className={`et-marker et-marker-${status}`} aria-hidden="true" />;
}

function StepRowItem({
  step,
  isLiveCard,
  streamingReasoning,
  onRetry,
  onSwitchModelRetry,
}: {
  step: TraceStep;
  isLiveCard: boolean;
  streamingReasoning?: TraceFrame["streamingReasoning"];
  onRetry?: () => void;
  onSwitchModelRetry?: () => void;
}) {
  const [open, setOpen] = useState(false);

  const isReasoning = step.kind === "reasoning";
  const isLiveReasoning = isLiveCard && isReasoning && step.status === "running";
  const hasDetail = Boolean(
    step.rawArgs ||
      step.rawResult ||
      step.errorDetail ||
      (step.children && step.children.length > 0) ||
      (isReasoning && step.reasoningText),
  );

  const activeReasoningText =
    isLiveReasoning && streamingReasoning?.stepId === step.id
      ? streamingReasoning.text
      : step.reasoningText;

  const rightText =
    isLiveReasoning && streamingReasoning?.stepId === step.id
      ? `${streamingReasoning.tokens} tk`
      : step.rightMeta;

  // Reasoning shows an animated 4-line masked stream while live, or toggles full text on click when settled
  const showBody = isLiveReasoning || (hasDetail && open);

  const rowContent = (
    <>
      <StatusMarker status={step.status} />
      <span className="et-step-main">
        <span className="et-step-title">{step.title}</span>
        {step.subtitle && <span className="et-step-sub">{step.subtitle}</span>}
      </span>
      {rightText && <span className="et-step-right">{rightText}</span>}
      {hasDetail && (
        <span className={`et-chevron ${showBody ? "is-open" : ""}`} aria-hidden="true">
          <ChevronRight size={11} />
        </span>
      )}
    </>
  );

  return (
    <div className={`et-step-item ${step.status === "error" ? "is-error" : ""}`}>
      {hasDetail ? (
        <button
          type="button"
          className="et-step-row"
          aria-expanded={showBody}
          onClick={() => setOpen((v) => !v)}
        >
          {rowContent}
        </button>
      ) : (
        <div className="et-step-row">{rowContent}</div>
      )}

      {step.status === "running" && step.progress !== undefined && (
        <span className="et-row-progress" aria-hidden="true">
          <span
            className="et-row-progress-fill"
            style={{ transform: `scaleX(${Math.min(1, Math.max(0.05, step.progress))})` }}
          />
        </span>
      )}

      {isReasoning && showBody && activeReasoningText && (
        <div className="et-reasoning-wrap">
          <div className={isLiveReasoning ? "et-reasoning-live" : "et-reasoning-full"}>
            {activeReasoningText}
            {isLiveReasoning && <span className="et-prose-caret" aria-hidden="true" />}
          </div>
        </div>
      )}

      {!isReasoning && showBody && (
        <>
          {step.children && step.children.length > 0 && (
            <div className="et-nested-list">
              {step.children.map((child) => (
                <StepRowItem
                  key={child.id}
                  step={child}
                  isLiveCard={isLiveCard}
                  streamingReasoning={streamingReasoning}
                />
              ))}
            </div>
          )}
          {step.errorDetail && (
            <div className="et-error-box">
              <div>{step.errorDetail}</div>
              {(onRetry || onSwitchModelRetry) && (
                <div className="et-error-actions">
                  {onRetry && (
                    <button type="button" className="et-retry-inline" onClick={onRetry}>
                      <RotateCw size={11} />
                      重试
                    </button>
                  )}
                  {onSwitchModelRetry && (
                    <button type="button" className="et-switch-inline" onClick={onSwitchModelRetry}>
                      切换模型重试 (GPT-5)
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {(step.rawArgs || step.rawResult) && (
            <div className="et-detail-box">
              {step.rawArgs && (
                <div className="et-detail-block">
                  <span className="et-detail-label">调用参数（原始 JSON）</span>
                  <pre className="et-detail-pre">{step.rawArgs}</pre>
                </div>
              )}
              {step.rawResult && (
                <div className="et-detail-block">
                  <span className="et-detail-label">原始返回结果</span>
                  <pre className="et-detail-pre">{step.rawResult}</pre>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ChangeReceipt({
  changes,
  onToggleUndo,
  insideCard,
}: {
  changes: TraceChange[];
  onToggleUndo: (id: string) => void;
  insideCard?: boolean;
}) {
  const [diffOpen, setDiffOpen] = useState(false);
  if (changes.length === 0) return null;

  const standing = changes.filter((c) => !c.undone);
  const totalAdd = standing.reduce((s, c) => s + c.added, 0);
  const totalDel = standing.reduce((s, c) => s + c.removed, 0);
  const firstFile = changes[0].file;
  const allUndone = standing.length === 0;

  return (
    <div>
      <div className="et-receipt-bar">
        <span>
          {allUndone ? "↳ 已撤回全部修改" : `↳ 已修改 ${standing.length} 处`}
        </span>
        {!allUndone && (
          <span className="et-receipt-stats">
            <span className="et-diff-add">+{totalAdd}</span>{" "}
            <span className="et-diff-del">−{totalDel}</span>
          </span>
        )}
        <span className="et-step-sub">
          {changes.length > 1 ? `${firstFile} 等 ${changes.length} 份` : firstFile}
        </span>
        <span className="et-receipt-spacer" />
        <button type="button" className="et-link-btn" onClick={() => setDiffOpen((v) => !v)}>
          {diffOpen ? "收起改动" : "查看改动"}
        </button>
        <button
          type="button"
          className="et-link-btn"
          onClick={() => changes.forEach((c) => onToggleUndo(c.id))}
        >
          {allUndone ? "恢复演示" : changes.length > 1 ? "全部撤回" : "撤回"}
        </button>
      </div>
      {diffOpen && (
        <div className="et-diff-drawer" style={insideCard ? { borderLeft: "none", borderRight: "none", borderBottom: "none" } : undefined}>
          {changes.map((chg) => (
            <div key={chg.id} className="et-diff-file">
              <div className="et-diff-file-head">
                <span>
                  {chg.entity ? `${chg.entity} / ${chg.file}` : chg.file}
                  {chg.autoApproved && !chg.undone ? " · 本次自动批准" : ""}
                  {chg.undone ? " · 已撤回" : ""}
                </span>
                <button type="button" className="et-link-btn" onClick={() => onToggleUndo(chg.id)}>
                  {chg.undone ? "恢复" : "撤回此项"}
                </button>
              </div>
              <div className="et-diff-lines">
                {chg.lines.map((ln, idx) => (
                  <div key={idx} className={`et-diff-line ${ln.kind === "add" ? "is-add" : ln.kind === "del" ? "is-del" : ""}`}>
                    <span className="et-diff-ln">{ln.lineNo}</span>
                    <span>{ln.kind === "add" ? "+" : ln.kind === "del" ? "−" : " "}</span>
                    <span>{ln.text}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface TraceCardProps {
  surface: SurfaceId;
  modelName: string;
  modelGroup?: string;
  isLive: boolean;
  elapsedSec: number;
  frame: TraceFrame;
  density: DensityMode;
  receiptMode: ReceiptMode;
  changes: TraceChange[];
  onToggleUndo: (id: string) => void;
  onRetry?: () => void;
  onSwitchModelRetry?: () => void;
  retryLabel?: string;
  /** Roleplay or external settled toggle override */
  defaultExpanded?: boolean;
  hideHeaderWhenExternal?: boolean;
}

function ExecutionTraceCard({
  surface,
  modelName,
  modelGroup,
  isLive,
  elapsedSec,
  frame,
  density,
  receiptMode,
  changes,
  onToggleUndo,
  onRetry,
  onSwitchModelRetry,
  retryLabel = "重试",
}: TraceCardProps) {
  // While live, open automatically so user watches progress; when settled, collapse smoothly to 1 line
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const prevLive = useRef(isLive);

  useEffect(() => {
    if (prevLive.current !== isLive) {
      prevLive.current = isLive;
      setManualOpen(null);
    }
  }, [isLive]);

  const expanded = manualOpen !== null ? manualOpen : isLive;

  const toolSteps = frame.steps.filter(
    (s) => s.kind === "tool" || s.kind === "subagent" || s.kind === "tool-args",
  );
  const roundsUsed = Math.max(1, frame.currentRound);
  const toolCount = toolSteps.length;
  const avgTokPerSec = elapsedSec > 0.2 ? Math.round(frame.outputTokens / elapsedSec) : 0;

  const isError = frame.terminal === "error";
  const isTruncated = frame.terminal === "truncated";
  const headerStatus: StepStatus = isLive
    ? "running"
    : isError
      ? "error"
      : isTruncated
        ? "warning"
        : "done";

  const settledSummaryText = (() => {
    if (isError || isTruncated) {
      return frame.terminalMessage ?? frame.liveAction;
    }
    if (surface === "consistency") {
      const segs = frame.steps.filter((s) => s.kind === "segment").length || 3;
      return density === "minimal"
        ? "核对完成"
        : `完成 · ${segs} 段 · ${roundsUsed} 轮`;
    }
    if (density === "minimal") {
      return toolCount > 0 ? `完成 · ${toolCount} 次工具` : "完成";
    }
    return toolCount > 0 ? `完成 · ${roundsUsed} 轮 · ${toolCount} 次工具` : "完成";
  })();

  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isLive && expanded && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [isLive, expanded, frame.steps.length, frame.streamingReasoning?.text]);

  const cardClasses = [
    "et-card",
    isLive ? "is-live" : "",
    expanded ? "is-expanded" : "",
    isError ? "is-error" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div>
      <div className={cardClasses}>
        {isLive && <div className="et-live-sheen" aria-hidden="true" />}

        <div className="et-head-row">
          <button
            type="button"
            className="et-head"
            aria-expanded={expanded}
            onClick={() => setManualOpen((v) => !(v ?? isLive))}
          >
            <span className="et-head-left">
              <StatusMarker status={headerStatus} />
              <span className="et-head-title">
                {isLive ? frame.liveAction : settledSummaryText}
              </span>
              {!isLive && receiptMode === "inside" && changes.some((c) => !c.undone) && (
                <span className="et-writes-pill">
                  写入 {changes.filter((c) => !c.undone).length} 处
                </span>
              )}
            </span>

            <span className="et-head-right">
              {isLive ? (
                <>
                  {frame.toolProgressLabel ? (
                    <span className="et-wait-label">{frame.toolProgressLabel}</span>
                  ) : frame.tokPerSec === 0 ? (
                    <span className="et-wait-label">等待首字</span>
                  ) : frame.tokPerSec !== null ? (
                    <span className="et-tok-speed">
                      <span className="et-tok-dot" aria-hidden="true" />
                      {frame.tokPerSec} tok/s
                    </span>
                  ) : null}
                  <span className="et-meta-sep">·</span>
                  <span className="et-head-title-rounds">
                    {frame.currentRound}/{frame.maxRounds} 轮
                  </span>
                  <span className="et-head-title-rounds et-meta-sep">·</span>
                  <span>{formatLiveClock(elapsedSec)}</span>
                </>
              ) : (
                <>
                  <span
                    className="et-meta-model"
                    title={modelGroup ? `${modelName}（${modelGroup}）` : modelName}
                  >
                    {modelName}
                  </span>
                  <span className="et-meta-sep">·</span>
                  <span>{formatDuration(elapsedSec)}</span>
                  <span className="et-meta-sep">·</span>
                  <span>
                    <span className="et-meta-tokens-in">{formatTk(frame.inputTokens)} / </span>
                    {formatTk(frame.outputTokens)} tk
                  </span>
                </>
              )}
              <span className={`et-chevron ${expanded ? "is-open" : ""}`} aria-hidden="true">
                <ChevronRight size={11} />
              </span>
            </span>
          </button>

          {!isLive && (isError || isTruncated) && onRetry && (
            <button type="button" className="et-retry-btn" onClick={onRetry}>
              <RotateCw size={11} />
              {retryLabel}
            </button>
          )}
        </div>

        <div className={`et-collapse ${expanded ? "is-open" : ""}`}>
          <div className="et-collapse-inner">
            <div className="et-body">
              <div className="et-bill-bar">
                <span>
                  模型 <strong>{modelName}</strong>
                  {modelGroup ? `（${modelGroup}）` : ""}
                </span>
                <span>·</span>
                <span>耗时 {formatDuration(elapsedSec)}</span>
                {avgTokPerSec > 0 && (
                  <>
                    <span>·</span>
                    <span>均值 {avgTokPerSec} tok/s</span>
                  </>
                )}
                <span>·</span>
                <span>
                  {formatTk(frame.inputTokens)} 入 / {formatTk(frame.outputTokens)} 出 tk
                </span>
              </div>

              <div className="et-steps-scroll with-scrollbar" ref={scrollRef}>
                {frame.steps.map((step) => (
                  <StepRowItem
                    key={step.id}
                    step={step}
                    isLiveCard={isLive}
                    streamingReasoning={frame.streamingReasoning}
                    onRetry={onRetry}
                    onSwitchModelRetry={onSwitchModelRetry}
                  />
                ))}
              </div>

              {!isLive && receiptMode === "inside" && (
                <ChangeReceipt changes={changes} onToggleUndo={onToggleUndo} insideCard />
              )}
            </div>
          </div>
        </div>
      </div>

      {!isLive && receiptMode === "below" && (
        <ChangeReceipt changes={changes} onToggleUndo={onToggleUndo} />
      )}
    </div>
  );
}

// ─── Main Interactive Prototype ──────────────────────────────────────────────

const SIMULATIONS: Record<SurfaceId, SurfaceSimulation> = {
  chat: CHAT_SIMULATION,
  generate: GENERATE_SIMULATION,
  consistency: CONSISTENCY_SIMULATION,
  roleplay: ROLEPLAY_SIMULATION,
};

export function ExecutionTraceReview({ standalone = false }: { standalone?: boolean }) {
  const [theme, setTheme] = useState("paper");
  const [surface, setSurface] = useState<SurfaceId>("chat");
  const [generateMode, setGenerateMode] = useState<GenerateSubMode>("single");
  const [density, setDensity] = useState<DensityMode>("standard");
  const [receiptMode, setReceiptMode] = useState<ReceiptMode>("below");
  const [narrow, setNarrow] = useState(false);

  const [scenario, setScenario] = useState<RunScenario>("normal");
  const [playing, setPlaying] = useState(true);
  const [simElapsed, setSimElapsed] = useState(0);
  const [runSeed, setRunSeed] = useState(0);
  const [selectedParallelId, setSelectedParallelId] = useState(PARALLEL_DRAFTS[0].id);
  const [parallelDrafts, setParallelDrafts] = useState<ParallelModelDraft[]>(PARALLEL_DRAFTS);
  const [overrideModel, setOverrideModel] = useState<string | null>(null);
  const [changes, setChanges] = useState<TraceChange[]>(CHAT_SIMULATION.changes);
  const [rpTraceOpen, setRpTraceOpen] = useState(false);

  const sim = SIMULATIONS[surface];
  const lastFrame = sim.frames[sim.frames.length - 1];
  const totalSec = lastFrame.atSec;

  // Reset timeline when switching surface or pressing replay
  const startSimulation = (
    nextScenario: RunScenario = "normal",
    jumpToEnd = false,
    nextOverrideModel: string | null = null,
  ) => {
    setScenario(nextScenario);
    setOverrideModel(nextOverrideModel);
    setParallelDrafts(PARALLEL_DRAFTS);
    setChanges(sim.changes.map((c) => ({ ...c, undone: false })));
    if (jumpToEnd) {
      setSimElapsed(totalSec);
      setPlaying(false);
    } else {
      setSimElapsed(0);
      setPlaying(true);
    }
    setRunSeed((n) => n + 1);
  };

  useEffect(() => {
    startSimulation("normal", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface]);

  useEffect(() => {
    if (!playing) return;
    const tickMs = 80;
    const id = window.setInterval(() => {
      setSimElapsed((prev) => {
        const stopCap =
          scenario === "error" || scenario === "truncated"
            ? Math.min(totalSec, 3.6)
            : totalSec;
        const next = prev + tickMs / 1000;
        if (next >= stopCap) {
          setPlaying(false);
          return stopCap;
        }
        return next;
      });
    }, tickMs);
    return () => window.clearInterval(id);
  }, [playing, totalSec, scenario, runSeed]);

  // Pick current frame along the timeline
  const rawFrame = useMemo(() => {
    let chosen = sim.frames[0];
    for (const f of sim.frames) {
      if (simElapsed >= f.atSec) chosen = f;
    }
    return chosen;
  }, [sim.frames, simElapsed]);

  const stopCap =
    scenario === "error" || scenario === "truncated"
      ? Math.min(totalSec, 3.6)
      : totalSec;
  const isFinished =
    scenario === "stopped" ||
    (!playing && simElapsed >= stopCap - 0.05) ||
    rawFrame.terminal === "done";
  const isLive = playing && !isFinished;

  // Add subtle live tok/s jitter when streaming tokens so motion feels alive
  const jitteredFrame = useMemo(() => {
    let frame = rawFrame;
    if (isLive && frame.tokPerSec && frame.tokPerSec > 0) {
      const wave = Math.round(Math.sin(simElapsed * 6.5) * 4 + Math.cos(simElapsed * 3.1) * 2);
      frame = { ...frame, tokPerSec: Math.max(24, frame.tokPerSec + wave) };
    }
    if (isFinished && scenario !== "normal") {
      return applyScenarioToFrame(frame, scenario);
    }
    return frame;
  }, [rawFrame, isLive, isFinished, simElapsed, scenario, sim]);

  const toggleUndo = (id: string) => {
    setChanges((prev) => prev.map((c) => (c.id === id ? { ...c, undone: !c.undone } : c)));
  };

  const activeDraft: ParallelModelDraft =
    parallelDrafts.find((d) => d.id === selectedParallelId) ?? parallelDrafts[0];

  const retryParallelDraft = (draftId: string) => {
    setParallelDrafts((prev) =>
      prev.map((d) =>
        d.id === draftId
          ? {
              ...d,
              status: "generating",
              tokPerSec: 74,
              elapsedSec: 0.4,
              outputTokens: 64,
              errorText: undefined,
              prose: "站台顶棚的冰霜在晨风里发出细碎的响声。",
              steps: [
                {
                  id: `${draftId}-retry-1`,
                  round: 1,
                  kind: "context",
                  status: "done",
                  title: "装配正文与关联条目",
                  subtitle: "第十二章 · 3,420 字",
                  rightMeta: "命中 2 条条目",
                },
                {
                  id: `${draftId}-retry-2`,
                  round: 1,
                  kind: "reasoning",
                  status: "running",
                  title: "思考中…",
                  rightMeta: "48 tk",
                  reasoningText: "重试请求已接通，继续从林知微收簪后的动作展开。",
                },
              ],
            }
          : d,
      ),
    );
    window.setTimeout(() => {
      setParallelDrafts((prev) =>
        prev.map((d) =>
          d.id === draftId
            ? {
                ...d,
                status: "done",
                tokPerSec: 72,
                elapsedSec: 4.8,
                outputTokens: 342,
                prose:
                  "站台顶棚的冰霜在晨风里发出细碎的响声。林知微把流云簪重新收稳，顺着人群尚未聚拢的边缘悄然退回候车廊阴影里。",
                steps: [
                  {
                    id: `${draftId}-retry-1`,
                    round: 1,
                    kind: "context",
                    status: "done",
                    title: "装配正文与关联条目",
                    subtitle: "第十二章 · 3,420 字",
                    rightMeta: "命中 2 条条目",
                  },
                  {
                    id: `${draftId}-retry-2`,
                    round: 1,
                    kind: "reasoning",
                    status: "done",
                    title: "思考过程",
                    rightMeta: "0.9s · 48 tk",
                    reasoningDurationSec: 0.9,
                    reasoningTokens: 48,
                    reasoningText: "重试请求已接通，继续从林知微收簪后的动作展开。",
                  },
                ],
              }
            : d,
        ),
      );
    }, 1600);
  };

  const chooseTheme = (id: string) => {
    const next = themes.find((t) => t.value === id);
    if (!next) return;
    applyThemeId(next.value, next.scheme);
    setTheme(next.value);
  };

  return (
    <div className="et-page">
      {standalone && (
        <div className="et-standalone-bar">
          <div className="et-standalone-title">
            <strong>执行过程卡片 · UI/UX 交互原型</strong>
            <span>Manuscript · 四端统一设计预览</span>
          </div>
          <div className="et-theme-wrap">
            <span>外观</span>
            <Select
              ariaLabel="选择主题外观"
              value={theme}
              options={themes.map(({ value, label }) => ({ value, label }))}
              onChange={chooseTheme}
            />
          </div>
        </div>
      )}

      <div className="et-intro">
        <h1>执行过程卡片：完成后如边注般极简，执行中如仪表盘般清晰</h1>
        <p>
          支持切换四个 AI 入口、实时重放动画（<code>tok/s</code> 速率、阻塞进度条、顶部渐隐思考流、参数流原地升级、自动平滑折叠）与出错/截断态。
        </p>
      </div>

      {/* ── Interactive Review Controls ── */}
      <div className="et-deck">
        <div className="et-deck-row">
          <div className="et-control-group">
            <span className="et-group-label">AI 入口</span>
            <div className="et-seg" role="group" aria-label="AI 入口切换">
              {(
                [
                  ["chat", "对话助手"],
                  ["generate", "生成"],
                  ["consistency", "一致性检查"],
                  ["roleplay", "扮演"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className="et-seg-btn"
                  aria-pressed={surface === id}
                  onClick={() => setSurface(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {surface === "generate" && (
            <div className="et-control-group">
              <span className="et-group-label">生成模式</span>
              <div className="et-seg" role="group" aria-label="生成模式切换">
                <button
                  type="button"
                  className="et-seg-btn"
                  aria-pressed={generateMode === "single"}
                  onClick={() => setGenerateMode("single")}
                >
                  单模型续写
                </button>
                <button
                  type="button"
                  className="et-seg-btn"
                  aria-pressed={generateMode === "parallel"}
                  onClick={() => setGenerateMode("parallel")}
                >
                  多模型并行
                </button>
              </div>
            </div>
          )}

          <div className="et-control-group">
            <span className="et-group-label">动画回放</span>
            <button
              type="button"
              className="et-btn et-btn-accent"
              onClick={() => startSimulation("normal", false)}
            >
              <RotateCcw size={12} />
              重播执行动画
            </button>
            <button
              type="button"
              className="et-btn"
              disabled={isFinished}
              onClick={() => setPlaying((v) => !v)}
            >
              {playing ? <Pause size={12} /> : <Play size={12} />}
              {playing ? "暂停" : "继续"}
            </button>
            <button
              type="button"
              className="et-btn"
              disabled={!isLive}
              onClick={() => {
                setPlaying(false);
                setScenario("stopped");
              }}
            >
              <Square size={11} />
              停止
            </button>
            <button
              type="button"
              className="et-btn"
              onClick={() => startSimulation("normal", true)}
            >
              跳到完成态
            </button>
          </div>
        </div>

        <div className="et-deck-row">
          <div className="et-control-group">
            <span className="et-group-label">异常模拟</span>
            <button
              type="button"
              className="et-btn et-btn-danger"
              aria-pressed={scenario === "error"}
              onClick={() => startSimulation("error", true)}
            >
              模拟出错 (429)
            </button>
            <button
              type="button"
              className="et-btn et-btn-warn"
              aria-pressed={scenario === "truncated"}
              onClick={() => startSimulation("truncated", true)}
            >
              模拟截断
            </button>
          </div>

          <div className="et-control-group">
            <span className="et-group-label">收起行密度</span>
            <div className="et-seg" role="group">
              <button
                type="button"
                className="et-seg-btn"
                aria-pressed={density === "standard"}
                onClick={() => setDensity("standard")}
              >
                标准（含轮/步数）
              </button>
              <button
                type="button"
                className="et-seg-btn"
                aria-pressed={density === "minimal"}
                onClick={() => setDensity("minimal")}
              >
                极简（仿 Codex）
              </button>
            </div>
          </div>

          <div className="et-control-group">
            <span className="et-group-label">文件回执位置</span>
            <div className="et-seg" role="group">
              <button
                type="button"
                className="et-seg-btn"
                aria-pressed={receiptMode === "below"}
                onClick={() => setReceiptMode("below")}
              >
                行下紧凑条
              </button>
              <button
                type="button"
                className="et-seg-btn"
                aria-pressed={receiptMode === "inside"}
                onClick={() => setReceiptMode("inside")}
              >
                收进卡片内
              </button>
            </div>
          </div>

          <div className="et-control-group">
            <span className="et-group-label">栏宽</span>
            <div className="et-seg" role="group">
              <button
                type="button"
                className="et-seg-btn"
                aria-pressed={!narrow}
                onClick={() => setNarrow(false)}
              >
                宽栏 760px
              </button>
              <button
                type="button"
                className="et-seg-btn"
                aria-pressed={narrow}
                onClick={() => setNarrow(true)}
              >
                窄侧栏 360px
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ── Stage Preview ── */}
      <div className="et-stage-wrap">
        <div className={`et-stage ${narrow ? "is-narrow" : ""}`}>
          <div className="et-stage-head">
            <div className="et-stage-title">
              <strong>
                {surface === "chat"
                  ? "对话助手 · 第十二章统筹"
                  : surface === "generate"
                    ? "生成面板 · 续写正文"
                    : surface === "consistency"
                      ? "一致性检查 · 全文核对"
                      : "扮演 · 林知微"}
              </strong>
              <span>
                {isLive
                  ? `运行中 · ${simElapsed.toFixed(1)}s`
                  : scenario === "error"
                    ? "已失败"
                    : scenario === "truncated"
                      ? "已截断"
                      : scenario === "stopped"
                        ? "已停止"
                        : "已收起（点击卡片可展开步骤）"}
              </span>
            </div>
          </div>

          <div className="et-stage-body">
            {/* Reference simple turn in Chat to show quiet single-round density */}
            {surface === "chat" && (
              <>
                <div className="et-turn-user">{CHAT_SIMPLE_SETTLED.userText}</div>
                <div className="et-turn-assistant">
                  <span className="et-gutter-dot" />
                  <div className="et-turn-col">
                    <ExecutionTraceCard
                      surface="chat"
                      modelName={CHAT_SIMPLE_SETTLED.modelName}
                      isLive={false}
                      elapsedSec={CHAT_SIMPLE_SETTLED.durationSec}
                      frame={{
                        atSec: CHAT_SIMPLE_SETTLED.durationSec,
                        liveAction: "完成",
                        currentRound: 1,
                        maxRounds: 12,
                        tokPerSec: CHAT_SIMPLE_SETTLED.avgTokPerSec,
                        inputTokens: CHAT_SIMPLE_SETTLED.inputTokens,
                        outputTokens: CHAT_SIMPLE_SETTLED.outputTokens,
                        steps: CHAT_SIMPLE_SETTLED.steps,
                        prose: CHAT_SIMPLE_SETTLED.assistantText,
                        terminal: "done",
                      }}
                      density={density}
                      receiptMode={receiptMode}
                      changes={[]}
                      onToggleUndo={toggleUndo}
                    />
                    <div className="et-prose">{CHAT_SIMPLE_SETTLED.assistantText}</div>
                  </div>
                </div>
              </>
            )}

            {/* User prompt / Scope bar */}
            <div className="et-turn-user">{sim.userPromptText}</div>

            {/* Parallel Generate view */}
            {surface === "generate" && generateMode === "parallel" ? (
              <div className="et-turn-col">
                <div className="et-parallel-tabs" role="group" aria-label="并行模型版本">
                  {parallelDrafts.map((draft) => (
                    <button
                      key={draft.id}
                      type="button"
                      className="et-parallel-tab"
                      aria-pressed={activeDraft.id === draft.id}
                      onClick={() => setSelectedParallelId(draft.id)}
                    >
                      <strong>{draft.modelName}</strong>
                      <span>
                        {draft.status === "generating"
                          ? `生成中 · ${draft.tokPerSec} tok/s`
                          : draft.status === "error"
                            ? `出错 · ${draft.elapsedSec}s`
                            : `完成 · ${draft.elapsedSec}s · ${formatTk(draft.outputTokens)} tk`}
                      </span>
                    </button>
                  ))}
                </div>
                <ExecutionTraceCard
                  surface="generate"
                  modelName={activeDraft.modelName}
                  isLive={activeDraft.status === "generating"}
                  elapsedSec={activeDraft.elapsedSec}
                  frame={{
                    atSec: activeDraft.elapsedSec,
                    liveAction:
                      activeDraft.status === "generating"
                        ? "正在生成续写正文"
                        : activeDraft.status === "error"
                          ? activeDraft.errorText ?? "运行出错"
                          : "完成",
                    currentRound: activeDraft.rounds,
                    maxRounds: 6,
                    tokPerSec: activeDraft.tokPerSec,
                    inputTokens: activeDraft.inputTokens,
                    outputTokens: activeDraft.outputTokens,
                    steps: activeDraft.steps,
                    prose: activeDraft.prose,
                    terminal: activeDraft.status === "error" ? "error" : activeDraft.status === "done" ? "done" : undefined,
                    terminalMessage: activeDraft.errorText,
                  }}
                  density={density}
                  receiptMode={receiptMode}
                  changes={[]}
                  onToggleUndo={toggleUndo}
                  onRetry={() => retryParallelDraft(activeDraft.id)}
                />
                {activeDraft.prose && (
                  <div className="et-prose">
                    {activeDraft.prose}
                    {activeDraft.status === "generating" && (
                      <span className="et-prose-caret" aria-hidden="true" />
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* Active / Main turn across Chat, Single Generate, Consistency, Roleplay */
              <div className="et-turn-assistant">
                <span
                  className={`et-gutter-dot ${
                    isLive ? "is-live" : jitteredFrame.terminal === "error" ? "is-error" : ""
                  }`}
                />
                <div className="et-turn-col">
                  <ExecutionTraceCard
                    surface={surface}
                    modelName={overrideModel ?? sim.modelName}
                    modelGroup={overrideModel ? undefined : sim.modelGroup}
                    isLive={isLive}
                    elapsedSec={isLive ? simElapsed : sim.durationSec}
                    frame={jitteredFrame}
                    density={density}
                    receiptMode={receiptMode}
                    changes={surface === "chat" ? changes : []}
                    onToggleUndo={toggleUndo}
                    onRetry={() => startSimulation("normal", false, overrideModel)}
                    onSwitchModelRetry={() => startSimulation("normal", false, "GPT-5")}
                    retryLabel={scenario === "truncated" ? "继续重试" : "重试"}
                  />

                  {jitteredFrame.prose && (
                    <div className="et-prose">
                      {jitteredFrame.prose}
                      {isLive && <span className="et-prose-caret" aria-hidden="true" />}
                    </div>
                  )}

                  {/* Consistency live / done findings list */}
                  {surface === "consistency" && simElapsed >= 1.5 && scenario !== "error" && (
                    <div className="et-findings">
                      {CONSISTENCY_FINDINGS.map((f) => (
                        <div key={f.id} className={`et-finding-card is-${f.severity}`}>
                          <div className="et-finding-head">
                            <span>{f.title}</span>
                            <span className="et-finding-loc">{f.location}</span>
                          </div>
                          <div className="et-finding-desc">{f.detail}</div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Roleplay TurnTrace companion row after completion */}
                  {surface === "roleplay" && !isLive && (
                    <div>
                      <div className="et-rp-ledger-row">
                        <button
                          type="button"
                          className="et-rp-trace-btn"
                          aria-expanded={rpTraceOpen}
                          onClick={() => setRpTraceOpen((v) => !v)}
                        >
                          <span className={`et-chevron ${rpTraceOpen ? "is-open" : ""}`}>
                            <ChevronRight size={9} />
                          </span>
                          取材 常驻 3 · 本轮 2 · 1,240 字
                        </button>
                      </div>
                      {rpTraceOpen && (
                        <div className="et-detail-box" style={{ marginLeft: 0, marginTop: 6 }}>
                          <pre className="et-detail-pre">
                            {"常驻：林知微（绑定块）· 世界规则（系统）\n本轮命中：神器流云与变身方式 · 旧站台记忆区"}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
