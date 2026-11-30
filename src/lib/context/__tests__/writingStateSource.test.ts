import { expect, it, vi } from "vitest";
import { acceptedWritingPrefix } from "../writingStateSource";
import { readFile } from "../../fs/fileio";

vi.mock("../outline", () => ({
  resolveVolumes: async () => [{ chapters: ["a", "b", "c", "d"].map((name) => ({ path: "/p/" + name })) }],
}));
vi.mock("../../fs/fileio", () => ({ readFile: vi.fn(async (path: string) => path.slice(-1)) }));

it("follows the chosen bridge through its standalone boundary and picks up edited ancestors", async () => {
  const read = () => acceptedWritingPrefix("/p", [], "/p/d", "draft", "/p/b",
    (path) => ({ openingMode: path === "/p/b" ? "standalone" : "bridge", bridgePath: null }),
    new AbortController().signal);
  expect(await read()).toEqual({ text: "b\n\ndraft", incomplete: false });
  vi.mocked(readFile).mockResolvedValueOnce("edited");
  expect(await read()).toEqual({ text: "edited\n\ndraft", incomplete: false });
  expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).toEqual(["/p/b", "/p/b"]);
});
