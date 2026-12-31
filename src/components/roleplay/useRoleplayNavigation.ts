import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { foldBoundary } from "../../lib/agent/transcriptFold";
import type { LiveSession } from "../../stores/roleplayStore";

export function useRoleplayNavigation(
  session: LiveSession | undefined,
  jumpRef?: MutableRefObject<((turn: number) => void) | null>,
) {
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

  // 新内容到达就滚到底。用 layout effect，否则会看到一帧的旧位置。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [session?.turns.length, session?.streaming]);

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

  return { scrollRef, foldableAt, foldAt, showAllTurns, hiddenTurns, toggleFold, jumpToTurn };
}
