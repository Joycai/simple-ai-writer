import { compactTriggerFor, type ChatSessionMeta } from "../../lib/agent/compact";
import { compactChatHistory, summarizeForCompaction } from "../../lib/agent/compactRun";
import { requestStateUpdate, updateSkillState } from "../../lib/agent/skillStateRun";
import { isSkillStateEnabled } from "../../lib/agent/stateFlag";
import type { StreamMessage } from "../../lib/ai/types";
import type { ConnOptions } from "../../lib/ai/conn";

interface TurnCompaction {
  history: StreamMessage[];
  meta: ChatSessionMeta;
  historyCeiling: number;
  contextWindow: number | undefined;
  autoCompact: boolean;
  compactTriggerTokens: number;
  compactTriggerRatio: number;
  controller: AbortController;
  requireCurrent: () => void;
  conn: ConnOptions;
}

// ── Compaction (docs/feature/agent/chat-memory-plan.md §4) ──
// Between turns, before this turn's question goes in: if the history
// has outgrown the trigger, fold the oldest turns into the rolling
// summary. Best-effort — a failed summarize returns null and the turn
// proceeds on the uncompacted history (trimHistory still backstops
// mid-turn); only an abort propagates. The event lands in this turn's
// log so the author sees what was folded and can read the summary.
//
// 自动归纳 off (设置 → 上下文与记忆) skips this step entirely; 立即归纳
// (compactChatNow) is then the only fold, and trimHistory the only
// backstop. The trigger is the lowest of the author's two lines and
// the classic one — docs/feature/agent/compact-threshold-plan.md §B.0.
export async function compactBeforeTurn({
  history, meta, historyCeiling, contextWindow, autoCompact, compactTriggerTokens,
  compactTriggerRatio, controller, requireCurrent, conn,
}: TurnCompaction) {
  // ── 状态记忆 (docs/feature/agent/skill-state-memory-plan.md) ──
  // With the mode on for this conversation (and the Beta still on), the
  // fold is not a threshold event: every turn before the last one is
  // folded into the structured execution state, whatever the bar reads.
  // Best-effort like compaction — a model that twice returns something
  // the schema refuses leaves the history as it was, and the ordinary
  // threshold fold below then still backstops it, so the conversation
  // cannot grow without bound on a model that can't keep the state.
  if (meta.stateMode && isSkillStateEnabled()) {
    const updated = await updateSkillState({
      history,
      meta,
      ceilingTokens: historyCeiling,
      update: async (input) => {
        const result = await requestStateUpdate(
          conn,
          input,
          controller.signal,
        );
        requireCurrent();
        return result;
      },
    });
    requireCurrent();
    if (updated) return updated;
  }
  if (!autoCompact) return null;
  return compactChatHistory({
    history,
    meta,
    ceilingTokens: historyCeiling,
    triggerTokens: compactTriggerFor({
      contextSize: contextWindow,
      messageCeiling: historyCeiling,
      triggerTokens: compactTriggerTokens,
      triggerRatio: compactTriggerRatio,
    }).tokens,
    summarize: async (input) => {
      const summary = await summarizeForCompaction(
        conn,
        input,
        controller.signal,
      );
      requireCurrent();
      return summary;
    },
  });
}
