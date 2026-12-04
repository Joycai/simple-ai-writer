import { resolveWritingComparisonRange } from "../../lib/context/rag";
import { isSamePath } from "../../lib/paths";
import type { ContinueMode } from "../../stores/composerStore";
import type { WritingFocus } from "../../stores/openDocument";

type Selection = { selection: string; range: { from: number; to: number } | null };

export function resolveParallelWritingTarget(
  focus: WritingFocus,
  sourceFilePath: string | null,
  sourceText: string | null,
  edit: Selection | null,
  continuation: (Selection & { mode: ContinueMode }) | null,
): { from: number; to: number; replace: boolean } | null {
  if (!focus.settled || !focus.filePath || !sourceFilePath || !isSamePath(focus.filePath, sourceFilePath)) return null;
  const selection = edit ?? (continuation?.mode === "expand" ? continuation : null);
  if (selection) {
    const range = resolveWritingComparisonRange(focus.text, selection.selection, selection.range, sourceText);
    if (!range) return null;
    return { from: edit ? range.from : range.to, to: range.to, replace: !!edit };
  }
  if (!continuation) return null;
  const anchor = continuation.mode === "opening" ? 0 : focus.text.length;
  return { from: anchor, to: anchor, replace: false };
}
