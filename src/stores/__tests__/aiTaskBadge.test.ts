import { expect, it, vi } from "vitest";
import { withAiActivity } from "../../lib/aiActivity";
import { useAgentStore } from "../agentStore";
import { useAiTaskStore } from "../aiTaskStore";
import { installAiTaskBadge } from "../aiTaskBadge";

const { invoke } = vi.hoisted(() => {
  vi.stubGlobal("document", {
    documentElement: { setAttribute: () => {}, getAttribute: () => null },
  });
  return { invoke: vi.fn<(command: string, args: { visible: boolean }) => Promise<void>>() };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke,
}));
it("keeps concurrent work visible, ignores manual waits, and clears after cancellation or failure", async () => {
  invoke.mockResolvedValue(undefined);
  installAiTaskBadge();
  const updates = () => invoke.mock.calls
    .filter(([command]) => command === "set_ai_task_badge")
    .map(([, args]) => args.visible);
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const task = new AbortController();
  const image = new AbortController();
  let finishTask!: () => void;
  const taskResult = new Promise<void>((resolve) => { finishTask = resolve; });
  const runTask = withAiActivity(task.signal, () => taskResult, { pausesForApproval: true });
  let failImage!: (error: Error) => void;
  const imageResult = new Promise<never>((_, reject) => { failImage = reject; });
  const runImage = withAiActivity(image.signal, () => imageResult).catch(() => undefined);

  useAiTaskStore.setState({ isRunning: true, abortController: task });
  await flush();
  expect(updates()).toEqual([false, true]);

  const waiting = useAgentStore.getState().requestRoundExtension(3, 5, task, false);
  await flush();
  expect(updates()).toEqual([false, true]);

  failImage(new Error("Image provider failed"));
  await runImage;
  await flush();
  expect(updates()).toEqual([false, true, false]);

  useAgentStore.getState().resolveRoundLimit(task, { action: "extend", rounds: 5 });
  await waiting;
  await flush();
  expect(updates()).toEqual([false, true, false, true]);

  task.abort();
  useAiTaskStore.setState({ isRunning: false, abortController: null });
  finishTask();
  await runTask;
  await flush();
  expect(updates()).toEqual([false, true, false, true, false]);

  let finishUpdate!: () => void;
  invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { finishUpdate = resolve; }));
  const standalone = new AbortController();
  let finishStandalone!: () => void;
  const running = withAiActivity(standalone.signal, () => new Promise<void>((resolve) => { finishStandalone = resolve; }));
  await flush();
  standalone.abort();
  await flush();
  expect(updates().slice(-2)).toEqual([false, true]);
  finishUpdate();
  await flush();
  expect(updates().slice(-2)).toEqual([true, false]);
  finishStandalone();
  await running;

  const retryTask = new AbortController();
  useAiTaskStore.setState({ isRunning: true, abortController: retryTask });
  await flush();
  expect(updates().slice(-1)).toEqual([true]);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    invoke.mockRejectedValueOnce(new Error("Temporary native failure"));
    useAiTaskStore.setState({ isRunning: false, abortController: null });
    await vi.waitFor(() => expect(updates().slice(-3)).toEqual([true, false, false]));
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    warning.mockRestore();
  }
});
