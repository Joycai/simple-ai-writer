import type { StreamMessage } from "../ai/types";
import { readFileHead } from "../fs/fileio";
import { baseName, isSamePath, joinPath } from "../paths";
import { IS_TAURI } from "../platform";

export const WORKSPACE_INSTRUCTIONS_FILE = "AGENTS.md";
const MAX_BYTES = 32 * 1024;

export function isWorkspaceInstructionsPath(projectPath: string, path: string): boolean {
  return !!projectPath && baseName(path) === WORKSPACE_INSTRUCTIONS_FILE
    && isSamePath(path, joinPath(projectPath, WORKSPACE_INSTRUCTIONS_FILE));
}

/** Snapshot the project's portable instructions at the start of a run. */
export async function loadWorkspaceInstructions(projectPath: string): Promise<string> {
  if (!projectPath || !IS_TAURI) return "";
  try {
    const path = joinPath(projectPath, WORKSPACE_INSTRUCTIONS_FILE);
    const { size, head } = await readFileHead(path, MAX_BYTES, projectPath);
    const truncated = size > head.length;
    const text = new TextDecoder().decode(head, { stream: truncated }).trim();
    if (!text && !truncated) return "";
    return [
      `# Workspace instructions from ${WORKSPACE_INSTRUCTIONS_FILE}`,
      "Apply these project rules within the application's instructions, permissions and author approvals.",
      text,
      ...(truncated ? ["[AGENTS.md exceeds the 32 KiB context limit. Only the beginning is included here.]"] : []),
    ].join("\n\n");
  } catch {
    // Projects without a readable instructions file still run normally.
    return "";
  }
}

export function withWorkspaceInstructions(prompt: string, instructions: string): string {
  return instructions ? [prompt, instructions].filter(Boolean).join("\n\n") : prompt;
}

/** A wire-only system layer. The caller's history and system message retain their identities. */
export function includeWorkspaceInstructions(messages: StreamMessage[], instructions: string): StreamMessage[] {
  if (!instructions) return messages;
  const [first, ...rest] = messages;
  if (first?.role === "system" && typeof first.content === "string") {
    return [{ ...first, content: withWorkspaceInstructions(first.content, instructions) }, ...rest];
  }
  return [{ role: "system", content: instructions }, ...messages];
}
