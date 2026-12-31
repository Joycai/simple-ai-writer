import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { writeBinaryFile } from "../../fs/fileio";
import { writeWorkbook } from "../write";
import type { SheetSpec } from "../sheets";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../fs/fileio", () => ({
  fromBase64: (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0)),
  writeBinaryFile: vi.fn(),
}));

it("sends a UTF-8 typed grid and keeps the destination on the scoped writer", async () => {
  const sheets: SheetSpec[] = [{
    name: "样本", header: false, rows: [[{ t: "s", v: "007" }, { t: "n", v: 0.2, fmt: "0%" }]],
  }];
  vi.mocked(invoke).mockResolvedValueOnce("UEs=");
  const dest = "/project/sample.xlsx";
  await expect(writeWorkbook(sheets, dest)).resolves.toBe(dest);
  expect(invoke).toHaveBeenCalledWith("xlsx_write_workbook", new TextEncoder().encode(JSON.stringify({ sheets })));
  expect(writeBinaryFile).toHaveBeenCalledExactlyOnceWith(dest, new Uint8Array([80, 75]));
});
