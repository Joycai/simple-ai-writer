import i18n from "../../i18n";
import { presetForTools } from "../agent/presets";
import { promptParams } from "../profile/active";
import type { ResolvedTask } from "../profile/resolve";

interface TaskInstruction {
  task: ResolvedTask;
  prompts: readonly { scene: string; content: string }[];
  ask?: string;
  length?: number;
  documentText: string;
  workflow?: string;
  docx?: string;
}

/** The task layer only. Never use this string as the author's retrieval query. */
export function resolveTaskInstruction({
  task, prompts, ask = "", length = 500, documentText, workflow, docx,
}: TaskInstruction): string {
  const params = promptParams(i18n.language === "zh-CN", task.packId);
  // Empty overrides deliberately suppress a built-in prefix, never the author's words.
  const prefix = prompts.find(p => p.scene === task.id)?.content
    ?? (task.instructionKey ? i18n.t(task.instructionKey, { length, ...params }) : "");
  const sections = [task.freeform ? (prefix ? `${prefix}\n\n${ask}` : ask) : prefix];
  const tools = presetForTools(task.tools)?.tools;
  if (workflow && tools?.includes("read_workflow")) sections.push(workflow);
  if (docx && tools?.includes("export_docx")) sections.push(docx);
  if (task.continuation && !documentText.trim()) {
    sections.push(i18n.t("ai.instructions.continueNewChapter", params));
  }
  return sections.join("\n\n");
}
