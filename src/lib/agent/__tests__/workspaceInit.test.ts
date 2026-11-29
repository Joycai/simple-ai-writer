import { describe, expect, it } from "vitest";
import { partitionByGroup, type Proposal } from "../registry";
import { isWorkspaceInstructionsWrite, WORKSPACE_INIT_PRESET } from "../workspaceInit";

describe("workspace initialization", () => {
  it("exposes local discovery and approved file writes from round one", () => {
    const { resident } = partitionByGroup(WORKSPACE_INIT_PRESET.tools, WORKSPACE_INIT_PRESET.residentGroups);
    expect(resident).toEqual(WORKSPACE_INIT_PRESET.tools);
    expect(resident).toEqual([
      "list_files", "read_file", "list_lore_entities", "read_lore_entity",
      "create_file", "propose_edit", "rewrite_document",
    ]);
    expect(WORKSPACE_INIT_PRESET.serverTools).toBe("off");
  });

  it("allows only creating or editing the root rules file", () => {
    const create = { id: "create", kind: "create", content: "# Workspace rules", path: "D:/Writing/AGENTS.md" } as const;
    const allowed = (proposal: Proposal) => isWorkspaceInstructionsWrite("D:\\Writing", proposal);
    expect(allowed(create)).toBe(true);
    expect(allowed({ ...create, isDir: true })).toBe(false);
    expect(allowed({ ...create, path: "D:/Writing/notes/AGENTS.md" })).toBe(false);
    expect(allowed({ ...create, path: "D:/Other/AGENTS.md" })).toBe(false);
    expect(allowed({ ...create, path: "D:/Writing/notes.md" })).toBe(false);
    expect(allowed({ ...create, kind: "rewrite", original: "old rules" })).toBe(true);
    expect(allowed({ ...create, path: "d:/writing/agents.md", kind: "rewrite", original: "old rules" })).toBe(true);
    expect(isWorkspaceInstructionsWrite("/writing", { ...create, path: "/writing/agents.md" })).toBe(false);
    expect(allowed({ id: "delete", kind: "delete", path: create.path, chars: 20 })).toBe(false);
  });
});
