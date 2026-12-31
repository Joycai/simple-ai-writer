import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useIsPresent } from "motion/react";
import { roleplayComposerOf, useComposerStore } from "../../stores/composerStore";
import { useProjectStore } from "../../stores/projectStore";
import { useKeptSelection, useMentionReads, useMentionState, useOwnDraft } from "../common/MentionPicker";
import { useDropAttachments } from "../ai/useDropAttachments";
import type { AttachedItem } from "../../lib/lore/aiTask";
import type { RoleplayAgent } from "../../lib/roleplay/model";

/** Keep draft ownership, asynchronous attachment claims and caret restoration together.
 * The outer pane receives drops and the transcript restores a rewound question. */
export function useRoleplayDraft(agent: RoleplayAgent) {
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
  /** 被拒的附件（太大 / 读不到）。下一次挑选会清掉它。 */
  const [refError, setRefError] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const placeSelection = useKeptSelection(taRef, draft);
  const projectPath = useProjectStore((s) => s.projectPath);
  const { dragging, dropping, dropProps } = useDropAttachments({
    enabled: !!projectPath,
    target: { kind: "roleplay", agentId: agent.id },
    getCurrentRefs: () => roleplayComposerOf(useComposerStore.getState(), agent.id).refs,
    setRefs,
    setError: setRefError,
    onAttached: () => taRef.current?.focus(),
  });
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

  const [composing, setComposing] = useState(false);
  const mirrorRef = useRef<HTMLDivElement>(null);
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
  const restoreDraft = (text: string) => {
    placeSelection({ start: text.length, end: text.length, dir: "none" }, text);
    setDraft(text);
    taRef.current?.focus();
  };
  return {
    composing, setComposing, mirrorRef, syncMirror,
    draft, setDraft, landDraft, restoreDraft, clearComposer, refs, setRefs, taRef, placeSelection,
    mention, reading, trackRead, failRead, refError, setRefError, projectPath, dragging, dropping, dropProps,
  };
}

export type RoleplayDraft = ReturnType<typeof useRoleplayDraft>;
