import { resolveParallelWritingTarget } from "./parallelWritingTarget";
import { useBatchStore } from "../../stores/batchStore";
import { useAiTaskStore } from "../../stores/aiTaskStore";
import { type Draft } from "../../lib/ai/drafts";
import { useEditorStore } from "../../stores/editorStore";
import { getWritingFocus } from "../../stores/openDocument";
import { spliceContinuation } from "../../lib/context/rag";
import { clearTarget } from "../../lib/editor/aiTarget";
import { flashInserted } from "../../lib/editor/insertFlash";
import { isSamePath } from "../../lib/paths";

export const readyWritingDraft = (draft: Draft | null | undefined) =>
  !!draft?.parallelModel && draft.done && !draft.error && !draft.stopped && !!draft.text.trim();

export function writingIsBusy() {
  const { isSettingUp, isRunning } = useAiTaskStore.getState();
  return isSettingUp || isRunning || useBatchStore.getState().running;
}

interface TaskEditsProps {
  parallelResult: boolean;
  activeDraft: Draft | null;
  outputMismatched: boolean;
  replaceRange: { from: number; to: number; } | null;
  content: string;
  output: string;
  clearOutput: () => void;
  continueAnchor: number | null;
  selectionSource: "marker" | "commit" | null;
  clearSelectionFrom: (source: "marker" | "commit") => void;
  targetSelectionRange: { from: number; to: number } | null;
}

export function taskEdits({
  parallelResult, activeDraft, outputMismatched, replaceRange, content, output,
  clearOutput, continueAnchor, selectionSource, clearSelectionFrom,
  targetSelectionRange,
}: TaskEditsProps) {
  /**
   * Flash the just-landed span once CodeMirror actually shows it.
   *
   * `setContent` lands in the store synchronously, but the doc only reaches
   * the editor once React re-renders `CodeEditor` with the new `value` prop
   * and its (passive, not layout) sync effect dispatches the change — a tick
   * this call stack hasn't reached yet. Flashing before then would paint a
   * range on the *old* document. rAF runs after that effect has committed.
   */
  const scheduleFlash = (from: number, to: number, filePath?: string | null) => {
    requestAnimationFrame(() => {
      const editor = useEditorStore.getState();
      if (editor.editorView && (!filePath || isSamePath(filePath, editor.filePath))) {
        flashInserted(editor.editorView, from, to);
      }
    });
  };

  const handleApply = () => {
    if (useAiTaskStore.getState().isSettingUp || useBatchStore.getState().running) return;
    if (parallelResult) {
      const state = useAiTaskStore.getState();
      const candidate = state.drafts.find(d => d.id === activeDraft?.id && state.activeDraftId === d.id);
      const current = getWritingFocus();
      const target = resolveParallelWritingTarget(
        current, state.sourceFilePath, state.outputSourceText, state.outputEditTarget, state.outputContinueTarget,
      );
      if (state.adoptedDraftId || !candidate || !readyWritingDraft(candidate) || !target) return;
      const { from, to, replace } = target;
      state.markDraftAdopted(candidate.id);
      if (useAiTaskStore.getState().adoptedDraftId !== candidate.id) return;
      const before = current.text.slice(0, from);
      const next = replace
        ? before + candidate.text + current.text.slice(to)
        : spliceContinuation(current.text, from, candidate.text);
      useEditorStore.getState().setContent(next);
      const lead = replace || !before || before.endsWith("\n\n") ? 0 : before.endsWith("\n") ? 1 : 2;
      scheduleFlash(from + lead, from + lead + candidate.text.length, current.filePath);
      return;
    }
    if (outputMismatched) return;
    const { setContent } = useEditorStore.getState();
    if (replaceRange) {
      setContent(content.slice(0, replaceRange.from) + output + content.slice(replaceRange.to));
      scheduleFlash(replaceRange.from, replaceRange.from + output.length);
      clearOutput();
      return;
    }
    const at = continueAnchor ?? content.length;
    setContent(spliceContinuation(content, at, output));
    // spliceContinuation may insert a 0/1/2-newline separator before the
    // passage itself (see rag.ts); the flashed span is the passage, not the
    // separator, so mirror its lead calculation to land on the real offset.
    const before = content.slice(0, at);
    const lead = !before || before.endsWith("\n\n") ? 0 : before.endsWith("\n") ? 1 : 2;
    const from = at + lead;
    scheduleFlash(from, from + output.length);
    clearOutput();
  };

  /** Put the caret where the continuation will be inserted. */
  const locateAnchor = () => {
    const view = useEditorStore.getState().editorView;
    if (!view || continueAnchor === null) return;
    const pos = Math.min(continueAnchor, view.state.doc.length);
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    view.focus();
  };

  /**
   * Drop the current edit target.
   *
   * A committed selection previously had no way out except switching files: it
   * kept the task armed against a passage the author may have moved on from.
   * Marked ranges clear through the editor (which also unpaints them); dragged
   * ones clear in the store.
   */
  const dismissTarget = () => {
    const view = useEditorStore.getState().editorView;
    if (selectionSource === "marker" && view) clearTarget(view);
    else clearSelectionFrom("commit");
  };

  /** Put the caret back on the passage this task will edit. */
  const locateSelection = () => {
    const view = useEditorStore.getState().editorView;
    if (!view || !targetSelectionRange) return;
    const to = Math.min(targetSelectionRange.to, view.state.doc.length);
    const from = Math.min(targetSelectionRange.from, to);
    view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
    view.focus();
  };

  return { locateAnchor, locateSelection, dismissTarget, handleApply };
}
