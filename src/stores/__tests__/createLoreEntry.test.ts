import { beforeEach, describe, expect, it, vi } from "vitest";
import { UNGROUPED, uniqueEntityId } from "../../lib/lore";
import { parseFrontmatter } from "../../lib/fs/markdown";
import { fileExists, renamePath, removeDir, writeBinaryFile, writeFile } from "../../lib/fs/fileio";
import { createLoreEntry, type EntryCreation } from "../createLoreEntry";

vi.mock("../../lib/fs/fileio", async (original) => ({
  ...await original<typeof import("../../lib/fs/fileio")>(),
  makeDir: vi.fn(async () => undefined),
  removeDir: vi.fn(async () => undefined),
  fileExists: vi.fn(async () => false),
  renamePath: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  writeBinaryFile: vi.fn(async () => undefined),
}));
vi.mock("../../lib/fs/images", async (original) => ({
  ...await original<typeof import("../../lib/fs/images")>(),
  readImageBytes: vi.fn(async () => ({ bytes: new Uint8Array([7]), ext: "png" })),
}));

const name = '[a] "b"';
const review = {
  aliases: ['x"y', "a\\b"], summary: 'line 1\n"quoted"\\end', content: "# edited\n---\nbody",
  avatar: "source.png",
};
function session() {
  const state = {
    index: {}, scope: ["Book, 1", UNGROUPED],
    scanProject: vi.fn(async () => undefined),
    markMutated: vi.fn(), selectEntity: vi.fn(),
  };
  const options: EntryCreation = { current: () => true, committed: vi.fn(), review };
  const submit = (id = "entry") => createLoreEntry(() => state, "/project", "person", id, name, options);
  return { state, options, submit };
}

beforeEach(() => vi.clearAllMocks());

describe("reviewed lore publication", () => {
  it("uses the edited fields, quotes multiline metadata and retains concrete scope through one write", async () => {
    const { submit, state } = session();
    vi.mocked(fileExists).mockResolvedValueOnce(true);
    await submit(await uniqueEntityId("/project", "person", "entry"));
    expect(writeFile).toHaveBeenCalledOnce();
    const [file, source] = vi.mocked(writeFile).mock.calls[0];
    const { data, content } = parseFrontmatter(source);
    expect(data).toMatchObject({ name, aliases: review.aliases, summary: review.summary, collections: ["Book, 1"] });
    expect(content.trimStart()).toBe(review.content);
    expect(file).toContain("/.ai-writer/tmp/");
    expect(writeBinaryFile).toHaveBeenCalledWith(file.replace("index.md", "avatar.png"), new Uint8Array([7]));
    expect(renamePath).toHaveBeenCalledWith(file.slice(0, -9), "/project/.ai-writer/lore/person/entry-2");
    expect(state.scanProject).toHaveBeenCalledOnce();
    expect(state.markMutated).toHaveBeenCalledOnce();
  });

  it("does not publish a partial entry after an avatar write error", async () => {
    const { state, submit, options } = session();
    vi.mocked(writeBinaryFile).mockRejectedValueOnce(new Error("disk full"));
    await expect(submit()).rejects.toThrow("disk full");
    expect(removeDir).toHaveBeenCalledWith(expect.stringContaining("/.ai-writer/tmp/lore-"));
    expect(renamePath).not.toHaveBeenCalled();
    expect(options.committed).not.toHaveBeenCalled();
    expect(state.scanProject).not.toHaveBeenCalled();
  });

  it("discards a cancelled staged review", async () => {
    const { options, submit } = session();
    const controller = new AbortController();
    options.signal = controller.signal;
    vi.mocked(writeFile).mockImplementationOnce(async () => { controller.abort(); });
    await submit();
    expect(removeDir).toHaveBeenCalledOnce();
    expect(renamePath).not.toHaveBeenCalled();
    await submit();
    expect(writeFile).toHaveBeenCalledOnce();
  });

  it("does not rescan or select after the originating project closes", async () => {
    const { options, submit, state } = session();
    let active = true;
    options.current = () => active;
    vi.mocked(renamePath).mockImplementationOnce(async () => { active = false; });
    await submit();
    expect(options.committed).toHaveBeenCalledOnce();
    expect(state.scanProject).not.toHaveBeenCalled();
    expect(state.selectEntity).not.toHaveBeenCalled();
  });

  it("keeps publication distinct from a failed refresh", async () => {
    const { options, submit, state } = session();
    state.scanProject.mockRejectedValueOnce(new Error("refresh failed"));
    await expect(submit()).rejects.toThrow("refresh failed");
    expect(options.committed).toHaveBeenCalledOnce();
    expect(renamePath).toHaveBeenCalledOnce();
  });
});
