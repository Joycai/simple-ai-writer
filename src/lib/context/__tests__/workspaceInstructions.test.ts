import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { estimateTextTokens } from "../../ai/tokenEstimate";
import { loadWorkspaceInstructions, workspaceInstructionsForBudget } from "../workspaceInstructions";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../platform", () => ({ IS_TAURI: true }));

const read = vi.mocked(invoke);

describe("workspace instructions", () => {
  it("uses the current project root and sees edits and deletion on the next run", async () => {
    read.mockResolvedValueOnce({ content: "# 统一规则\n\n使用简体中文。\n", truncated: false })
      .mockResolvedValueOnce({ content: "Use British spelling.", truncated: false })
      .mockResolvedValueOnce(null);

    expect(await loadWorkspaceInstructions("D:\\Writing\\")).toContain("使用简体中文。");
    expect(read).toHaveBeenLastCalledWith("fs_read_workspace_instructions", { projectRoot: "D:\\Writing\\", full: false });
    expect(await loadWorkspaceInstructions("/other")).toContain("Use British spelling.");
    expect(read).toHaveBeenLastCalledWith("fs_read_workspace_instructions", { projectRoot: "/other", full: false });
    expect(await loadWorkspaceInstructions("/other")).toBe("");
  });

  it("ignores blank files and marks a truncated prefix", async () => {
    read.mockResolvedValueOnce({ content: "\n  ", truncated: false })
      .mockResolvedValueOnce({ content: "Partial", truncated: true });

    expect(await loadWorkspaceInstructions("/project")).toBe("");
    const instructions = await loadWorkspaceInstructions("/project");
    expect(instructions).toContain("exceeds the 32 KiB context limit");
  });

  it("surfaces blocked files when explicitly initializing them", async () => {
    read.mockRejectedValueOnce(new Error("not a regular file"));
    await expect(loadWorkspaceInstructions("/project", true)).rejects.toThrow("not a regular file");
  });

  it("preserves a labeled prefix within a small model budget", () => {
    const instructions = `# Workspace instructions\n\n${"保留格式。".repeat(2000)}`;
    const fitted = workspaceInstructionsForBudget(instructions, 4096);
    expect(fitted).toContain("# Workspace instructions");
    expect(fitted).toContain("shortened to fit");
    expect(estimateTextTokens(fitted)).toBeLessThanOrEqual(2048);
  });
});
