import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { xlsxToMarkdown } from "../xlsx";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("passes the byte view directly and rejects oversized inputs before IPC", async () => {
  vi.mocked(invoke).mockResolvedValueOnce("## Sample");
  const view = new Uint8Array([1, 80, 75, 2]).subarray(1, 3);
  await expect(xlsxToMarkdown(view)).resolves.toBe("## Sample");
  await expect(xlsxToMarkdown(new Uint8Array(16 * 1024 * 1024 + 1))).rejects.toThrow("16 MB");
  expect(invoke).toHaveBeenCalledExactlyOnceWith("xlsx_to_markdown", view);
});
