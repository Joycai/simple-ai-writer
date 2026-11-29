import { describe, expect, it, vi } from "vitest";
import { readFileHead } from "../../fs/fileio";
import { loadWorkspaceInstructions } from "../workspaceInstructions";

vi.mock("../../fs/fileio", () => ({ readFileHead: vi.fn() }));
vi.mock("../../platform", () => ({ IS_TAURI: true }));

const read = vi.mocked(readFileHead);
const encode = (text: string) => new TextEncoder().encode(text);

describe("workspace instructions", () => {
  it("uses the current project root and sees edits and deletion on the next run", async () => {
    const original = encode("\uFEFF# 统一规则\n\n使用简体中文。\n");
    const updated = encode("Use British spelling.");
    read.mockResolvedValueOnce({ size: original.length, head: original })
      .mockResolvedValueOnce({ size: updated.length, head: updated })
      .mockRejectedValueOnce(new Error("missing"));

    expect(await loadWorkspaceInstructions("D:\\Writing\\")).toContain("使用简体中文。");
    expect(read).toHaveBeenLastCalledWith("D:/Writing/AGENTS.md", 32 * 1024, "D:\\Writing\\");
    expect(await loadWorkspaceInstructions("/other")).toContain("Use British spelling.");
    expect(read).toHaveBeenLastCalledWith("/other/AGENTS.md", 32 * 1024, "/other");
    expect(await loadWorkspaceInstructions("/other")).toBe("");
  });

  it("ignores blank files and marks a truncated UTF-8 prefix", async () => {
    const blank = encode("\n  ");
    const full = encode(`${"a".repeat(32 * 1024 - 1)}中`);
    read.mockResolvedValueOnce({ size: blank.length, head: blank })
      .mockResolvedValueOnce({ size: full.length, head: full.slice(0, 32 * 1024) });

    expect(await loadWorkspaceInstructions("/project")).toBe("");
    const instructions = await loadWorkspaceInstructions("/project");
    expect(instructions).toContain("exceeds the 32 KiB context limit");
    expect(instructions).not.toContain("�");
  });
});
