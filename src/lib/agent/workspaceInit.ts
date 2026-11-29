import { isWorkspaceInstructionsPath, WORKSPACE_INSTRUCTIONS_FILE } from "../context/workspaceInstructions";
import { joinPath } from "../paths";
import type { TaskPreset } from "./presets";
import type { Proposal } from "./registry";

export const WORKSPACE_INIT_PRESET: TaskPreset = {
  id: "workspace-init",
  tools: ["list_files", "read_file", "list_lore_entities", "read_lore_entity", "create_file", "propose_edit", "rewrite_document"],
  residentGroups: ["file_ops"],
  maxRounds: 12,
  finishPolicy: "force-text",
  serverTools: "off",
};

export function workspaceInitDirective(projectPath: string): string {
  const target = joinPath(projectPath, WORKSPACE_INSTRUCTIONS_FILE);
  return [
    `The author invoked /init to create or maintain ${JSON.stringify(target)}. Any text after /init is additional guidance for this file.`,
    "Inspect the project tree with list_files and the knowledge base with list_lore_entities. Read relevant project notes and representative knowledge-base entries to verify how this workspace is organized and used.",
    "If the file already exists, read it in full before proposing changes. Preserve the author's working rules and verified facts, remove obsolete or redundant guidance, and follow the existing language or the author's language.",
    "Keep the Markdown short and actionable. Cover only durable project-wide conventions, important paths, and where to find authoritative material. Leave detailed reference material in its source and do not copy secrets or invent project facts.",
    `Use create_file for a missing file or propose_edit/rewrite_document for an existing file. Propose changes only to the root ${WORKSPACE_INSTRUCTIONS_FILE}; the author must approve the changes. If the file is already current, say so without proposing a rewrite. Report what was actually applied.`,
  ].join("\n");
}

export function isWorkspaceInstructionsWrite(projectPath: string, proposal: Proposal): proposal is Extract<Proposal, { kind: "edit" | "rewrite" | "create" }> {
  return (proposal.kind === "edit" || proposal.kind === "rewrite" || (proposal.kind === "create" && !proposal.isDir))
    && isWorkspaceInstructionsPath(projectPath, proposal.path);
}
