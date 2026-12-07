/**
 * UI contract guards:
 * 1. No native `<select>` or `<datalist>` elements in `src/components/**` — use
 *    `common/Select` or `common/Combobox` so popups follow the active theme.
 * 2. No non-standard literal `border-radius` values in `src/components/**\/*.module.css`
 *    — only `0`, `0px`, `50%`, `999px`, or `var(--radius-*)`.
 * 3. No raw numeric `z-index` >= 50 in `src/components/**\/*.module.css` —
 *    overlay/modal/popover layers must use `var(--z-*)`.
 */
import { describe, expect, it } from "vitest";

declare const require: (m: string) => {
  readFileSync(p: string, enc: string): string;
  readdirSync(p: string, o: { withFileTypes: true }): { name: string; isDirectory(): boolean }[];
};
declare const process: { cwd(): string };

const fs = require("node:fs");
const COMPONENTS_DIR = `${process.cwd()}/src/components`;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== "__tests__") walk(p, out);
    } else {
      out.push(p);
    }
  }
  return out;
}

const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, "");
const stripTsComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ALLOWED_RADII = new Set(["0", "0px", "50%", "999px"]);

describe("UI component contract guards", () => {
  const allFiles = walk(COMPONENTS_DIR);

  it("forbids native <select> and <datalist> in components", () => {
    const tsxFiles = allFiles.filter((f) => f.endsWith(".tsx"));
    const offenders: string[] = [];
    for (const file of tsxFiles) {
      const src = stripTsComments(fs.readFileSync(file, "utf8"));
      if (/<(?:select|datalist)(?=[\s>])/.test(src)) {
        offenders.push(file.slice(process.cwd().length + 1));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps border-radius on tokens or sanctioned circles across component CSS modules", () => {
    const cssModules = allFiles.filter((f) => f.endsWith(".module.css"));
    const offenders: string[] = [];
    for (const file of cssModules) {
      const clean = stripCssComments(fs.readFileSync(file, "utf8"));
      for (const m of clean.matchAll(/border-radius\s*:\s*([^;]+);/g)) {
        const val = m[1].trim();
        if (!ALLOWED_RADII.has(val) && !/^var\(--radius-[\w-]+\)$/.test(val)) {
          offenders.push(`${file.slice(process.cwd().length + 1)}: ${val}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps z-index >= 50 on --z-* tokens across component CSS modules", () => {
    const cssModules = allFiles.filter((f) => f.endsWith(".module.css"));
    const offenders: string[] = [];
    for (const file of cssModules) {
      const clean = stripCssComments(fs.readFileSync(file, "utf8"));
      for (const m of clean.matchAll(/z-index\s*:\s*(\d+)\s*;/g)) {
        if (Number(m[1]) >= 50) {
          offenders.push(`${file.slice(process.cwd().length + 1)}: ${m[1]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
