import { describe, expect, it } from "vitest";
import {
  classifyDroppedFile,
  hasDraggedFiles,
  partitionDroppedFiles,
  sanitizeDropFileName,
} from "../dropFiles";

describe("classifyDroppedFile", () => {
  it("accepts PNG, JPEG, WebP, and GIF by MIME type", () => {
    expect(classifyDroppedFile({ name: "a.png", type: "image/png" })).toEqual({ kind: "image", ext: "png" });
    expect(classifyDroppedFile({ name: "b.jpg", type: "image/jpeg" })).toEqual({ kind: "image", ext: "jpg" });
    expect(classifyDroppedFile({ name: "c.webp", type: "image/webp" })).toEqual({ kind: "image", ext: "webp" });
    expect(classifyDroppedFile({ name: "d.gif", type: "image/gif" })).toEqual({ kind: "image", ext: "gif" });
  });

  it("falls back to extension when OS omits MIME or sends octet-stream", () => {
    expect(classifyDroppedFile({ name: "shot.PNG", type: "" })).toEqual({ kind: "image", ext: "png" });
    expect(classifyDroppedFile({ name: "photo.jpeg", type: "application/octet-stream" })).toEqual({ kind: "image", ext: "jpg" });
    expect(classifyDroppedFile({ name: "anim.webp", type: "" })).toEqual({ kind: "image", ext: "webp" });
    expect(classifyDroppedFile({ name: "loop.gif", type: "" })).toEqual({ kind: "image", ext: "gif" });
  });

  it("accepts .txt with text/plain or empty MIME", () => {
    expect(classifyDroppedFile({ name: "notes.txt", type: "text/plain" })).toEqual({ kind: "text", ext: "txt" });
    expect(classifyDroppedFile({ name: "DRAFT.TXT", type: "" })).toEqual({ kind: "text", ext: "txt" });
    expect(classifyDroppedFile({ name: "utf8.txt", type: "text/plain; charset=utf-8" })).toEqual({ kind: "text", ext: "txt" });
  });

  it("rejects all other formats, directories, and mismatched MIME types", () => {
    expect(classifyDroppedFile({ name: "chapter.md", type: "text/markdown" })).toBeNull();
    expect(classifyDroppedFile({ name: "report.pdf", type: "application/pdf" })).toBeNull();
    expect(classifyDroppedFile({ name: "spec.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })).toBeNull();
    expect(classifyDroppedFile({ name: "data.json", type: "application/json" })).toBeNull();
    expect(classifyDroppedFile({ name: "table.csv", type: "text/csv" })).toBeNull();
    expect(classifyDroppedFile({ name: "live.heic", type: "image/heic" })).toBeNull();
    expect(classifyDroppedFile({ name: "vector.svg", type: "image/svg+xml" })).toBeNull();
    expect(classifyDroppedFile({ name: "clip.mp4", type: "video/mp4" })).toBeNull();
    expect(classifyDroppedFile({ name: "folder.txt", type: "", isDirectory: true })).toBeNull();
    expect(classifyDroppedFile({ name: "fake.txt", type: "application/pdf" })).toBeNull();
  });
});

describe("partitionDroppedFiles", () => {
  it("separates accepted images and txt files from rejected files", () => {
    const { accepted, rejected } = partitionDroppedFiles([
      { name: "cover.png", type: "image/png" },
      { name: "outline.txt", type: "text/plain" },
      { name: "draft.md", type: "text/markdown" },
      { name: "slides.pdf", type: "application/pdf" },
    ]);
    expect(accepted.map((a) => [a.file.name, a.spec])).toEqual([
      ["cover.png", { kind: "image", ext: "png" }],
      ["outline.txt", { kind: "text", ext: "txt" }],
    ]);
    expect(rejected).toEqual(["draft.md", "slides.pdf"]);
  });
});

describe("hasDraggedFiles", () => {
  it("detects OS file drags while ignoring internal text drags", () => {
    expect(hasDraggedFiles({ types: ["Files"] })).toBe(true);
    expect(hasDraggedFiles({ types: ["text/plain"] })).toBe(false);
    expect(hasDraggedFiles(null)).toBe(false);
  });
});

describe("sanitizeDropFileName", () => {
  it("keeps basename and strips control characters", () => {
    expect(sanitizeDropFileName("C:\\Users\\me\\note\u0000.txt", "fallback.txt")).toBe("note.txt");
    expect(sanitizeDropFileName("", "fallback.txt")).toBe("fallback.txt");
  });
});
