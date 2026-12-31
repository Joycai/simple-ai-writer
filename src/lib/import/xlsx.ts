/**
 * .xlsx → Markdown. The conversion itself lives in Rust (`src-tauri/src/xlsx.rs`)
 * — this is just the IPC hop.
 *
 * Unlike the docx/pdf converters there is no lazy `import()` to do: the parser
 * ships inside the binary, so an author who never imports a spreadsheet pays
 * nothing for it either way.
 *
 * Tauri's byte-body transport avoids creating a JSON number per byte.
 */

import { invoke } from "@tauri-apps/api/core";

/**
 * Ceiling on a spreadsheet handed to the converter, well under the 64 MB the
 * importer allows a document in general.
 *
 * A spreadsheet that large is a data dump
 * rather than a document, and the row cap in xlsx.rs would discard most of it
 * on arrival anyway.
 */
const MAX_XLSX_BYTES = 16 * 1024 * 1024;

export async function xlsxToMarkdown(data: Uint8Array): Promise<string> {
  if (data.byteLength > MAX_XLSX_BYTES) {
    throw new Error(
      `Spreadsheet is too large to import (max ${MAX_XLSX_BYTES / 1024 / 1024} MB)`,
    );
  }
  return invoke<string>("xlsx_to_markdown", data);
}
