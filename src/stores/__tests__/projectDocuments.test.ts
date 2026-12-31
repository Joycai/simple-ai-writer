import { beforeEach, expect, it, vi } from "vitest";
import { getConvertJobs, resetConvertJobs } from "../convertJobs";
import { convertAndReveal, importProjectDocuments } from "../projectDocuments";

const h = vi.hoisted(() => ({
  projectPath: "/p", projectSession: 1, refreshFileTree: vi.fn(), setActiveFilePath: vi.fn(),
  convert: vi.fn(), choose: vi.fn(),
}));
vi.mock("../projectStore", () => ({ useProjectStore: { getState: () => h } }));
vi.mock("../../lib/import", () => ({ convertProjectFile: h.convert, importDocumentsDialog: h.choose }));

const session = { projectPath: "/p", projectSession: 1 };
beforeEach(() => {
  resetConvertJobs();
  vi.resetAllMocks();
  h.projectSession = 1;
});

it("shares the directory claim across both surfaces and releases it on rejection", async () => {
  h.convert.mockRejectedValue(new Error("disk"));
  const first = convertAndReveal(session, "/p/one.docx", "tree");
  await expect(convertAndReveal(session, "/p/two.pdf", "toolbar")).resolves.toBeUndefined();
  await expect(first).resolves.toEqual({ failure: "disk" });
  expect(h.convert).toHaveBeenCalledTimes(1);
  expect(getConvertJobs()).toEqual({ busy: [], failed: null });
  await convertAndReveal(session, "/p/two.pdf", "toolbar");
  expect(getConvertJobs().failed?.message).toBe("disk");
});

it("never activates a late import or conversion in a reopened project", async () => {
  h.choose.mockResolvedValue({ imported: [{ path: "/p/new.md" }], failures: [] });
  h.convert.mockResolvedValue("/p/new.md");
  const pending = importProjectDocuments(session, "/p", "docs");
  const converting = convertAndReveal(session, "/p/new.pdf", "tree");
  h.projectSession++;
  await Promise.all([pending, converting]);
  expect(h.refreshFileTree).not.toHaveBeenCalled();
  expect(h.setActiveFilePath).not.toHaveBeenCalled();
  expect(getConvertJobs().busy).toEqual([]);
});
