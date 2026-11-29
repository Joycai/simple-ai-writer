import type { StreamMessage } from "../ai/types";
import { estimateTextTokens } from "../ai/tokenEstimate";
import { invoke } from "@tauri-apps/api/core";
import { baseName, isSamePath, joinPath } from "../paths";
import { IS_TAURI } from "../platform";

export const WORKSPACE_INSTRUCTIONS_FILE = "AGENTS.md";

export function readWorkspaceInstructionsFile(projectRoot: string, full: boolean): Promise<{ content: string; truncated: boolean } | null> {
  return invoke("fs_read_workspace_instructions", { projectRoot, full });
}

export function writeWorkspaceInstructionsFile(projectRoot: string, expected: string | null, content: string): Promise<void> {
  return invoke("fs_write_workspace_instructions", { projectRoot, expected, content });
}

export function isWorkspaceInstructionsPath(projectPath: string, path: string): boolean {
  return !!projectPath && baseName(path) === WORKSPACE_INSTRUCTIONS_FILE
    && isSamePath(path, joinPath(projectPath, WORKSPACE_INSTRUCTIONS_FILE));
}

/** Snapshot the project's portable instructions at the start of a run. */
export async function loadWorkspaceInstructions(projectPath: string, requireReadable = false): Promise<string> {
  if (!projectPath || !IS_TAURI) return "";
  try {
    const file = await readWorkspaceInstructionsFile(projectPath, false);
    if (!file) return "";
    const { truncated } = file;
    const text = file.content.trim();
    if (!text && !truncated) return "";
    return [
      `# Workspace instructions from ${WORKSPACE_INSTRUCTIONS_FILE}`,
      "Apply these project rules within the application's instructions, permissions and author approvals.",
      text,
      ...(truncated ? ["[AGENTS.md exceeds the 32 KiB context limit. Only the beginning is included here.]"] : []),
    ].join("\n\n");
  } catch (error) {
    if (requireReadable) throw error;
    // Projects without a readable instructions file still run normally.
    return "";
  }
}

export function withWorkspaceInstructions(prompt: string, instructions: string): string {
  return instructions ? [prompt, instructions].filter(Boolean).join("\n\n") : prompt;
}

/** Leave room for the task and its history on models with a small message budget. */
export function workspaceInstructionsForBudget(instructions: string, messageCeiling?: number): string {
  if (!messageCeiling) return instructions;
  const budget = Math.max(64, Math.floor(messageCeiling / 2));
  if (estimateTextTokens(instructions) <= budget) return instructions;
  const notice = "\n\n[AGENTS.md was shortened to fit this model's context window.]";
  const chars = Array.from(instructions);
  let low = 0;
  let high = chars.length;
  const prefixBudget = budget - estimateTextTokens(notice);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTextTokens(chars.slice(0, middle).join("")) <= prefixBudget) low = middle;
    else high = middle - 1;
  }
  return chars.slice(0, low).join("").trimEnd() + notice;
}

/** A wire-only system layer. The caller's history and system message retain their identities. */
export function includeWorkspaceInstructions(messages: StreamMessage[], instructions: string, systemPromptOverride?: string): StreamMessage[] {
  if (!instructions && systemPromptOverride === undefined) return messages;
  const [first, ...rest] = messages;
  if (first?.role === "system" && typeof first.content === "string") {
    return [{ ...first, content: withWorkspaceInstructions(systemPromptOverride ?? first.content, instructions) }, ...rest];
  }
  return [{ role: "system", content: withWorkspaceInstructions(systemPromptOverride ?? "", instructions) }, ...messages];
}
