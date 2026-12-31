import { expect, it } from "vitest";
import { countWords } from "../markdown";

// Preserve the historical rule: CJK counts individually but does not break
// the remaining non-whitespace run ("a中b" counts as two).
function original(text: string): number {
  return (text.match(/[一-鿿぀-ゟ゠-ヿ]/g) ?? []).length
    + (text.replace(/[一-鿿぀-ゟ゠-ヿ]/g, "").match(/\S+/g) ?? []).length;
}

it("matches the original word count across script boundaries, whitespace and UTF-16", () => {
  const cases = [
    "", "中文。English! 日本語かな、カナ", "a中b", "a\r\nb\u00a0前\u3000后", "😀👩‍💻", "𠮷野家",
    "a\ud83d文\ude00b", "\u2028和\ufeff\u2029", "\u303f\u3040\u309f\u30a0\u30ff\u3100",
    "\u4dff\u4e00\u9fff\ua000", "zhong wen", "中文", "abc123\t，。　日\n".repeat(10000),
  ];
  for (const text of cases) expect(countWords(text)).toBe(original(text));
});
