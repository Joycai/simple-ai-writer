import { expect, it, vi } from "vitest";
import { writeFile } from "../../fs/fileio";
import { deleteWorkflowCard, saveWorkflowCard, subscribeWorkflowWrites, workflowRevision } from "../write";

vi.mock("../../fs/fileio", () => ({ makeDir: vi.fn(), writeFile: vi.fn(), removeFile: vi.fn() }));

it("invalidates forecasts only after successful workflow changes", async () => {
  const listener = vi.fn();
  const stop = subscribeWorkflowWrites(listener);
  const start = workflowRevision();
  const meta = { name: "A", description: "D", body: "B", disabled: false };
  try {
    vi.mocked(writeFile).mockRejectedValueOnce(new Error("disk"));
    await expect(saveWorkflowCard("/p", "a", meta)).rejects.toThrow("disk");
    expect(listener).not.toHaveBeenCalled();
    await saveWorkflowCard("/p", "a", meta);
    await saveWorkflowCard("/p", "a", { ...meta, disabled: true });
    await deleteWorkflowCard("/p", "a");
    expect(workflowRevision()).toBe(start + 3);
    expect(listener).toHaveBeenCalledTimes(3);
  } finally {
    stop();
  }
  await deleteWorkflowCard("/p", "b");
  expect(listener).toHaveBeenCalledTimes(3);
});
