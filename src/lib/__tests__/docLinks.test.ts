import MarkdownIt from "markdown-it";
import { expect, it } from "vitest";

declare function require(name: "node:fs"): { readFileSync(file: string, encoding: string): string };
declare function require(name: "node:path"): { posix: { dirname(p: string): string; join(...parts: string[]): string } };
declare function require(name: "node:child_process"): {
  execFileSync(cmd: string, args: string[], options: { encoding: string }): string;
};

const path = require("node:path").posix;
const md = new MarkdownIt();

// Use rendered Markdown links, including reference links and images, so examples
// inside code spans and fences do not become dependencies of the repository.
function targets(file: string, source: string) {
  const links: string[] = [];
  const images: string[] = [];
  for (const block of md.parse(source, {})) {
    for (const token of block.children ?? []) {
      const url = token.attrGet("href") ?? token.attrGet("src");
      if (typeof url !== "string" || !url || /^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(url)) continue;
      const local = decodeURIComponent(url.split(/[?#]/, 1)[0]);
      const target = path.join(path.dirname(file), local).replace(/\/$/, "");
      if (token.type === "image") images.push(target);
      else links.push(target);
    }
  }
  return { links, images };
}

function audit(files: Set<string>, read: (file: string) => string) {
  const docs = [...files].filter(f => f.startsWith("docs/") && f.endsWith(".md"));
  const dirs = new Set<string>();
  for (const file of files) {
    for (let dir = path.dirname(file); !dirs.has(dir); dir = path.dirname(dir)) dirs.add(dir);
  }
  const broken: string[] = [];
  const indexes = new Map<string, string[]>();
  for (const file of [...docs, "README.md", "AGENTS.md"]) {
    const { links, images } = targets(file, read(file));
    for (const target of [...links, ...images]) {
      if (!files.has(target) && !dirs.has(target)) broken.push(`${file} → ${target}`);
    }
    if (file.endsWith("/README.md")) indexes.set(file, links);
  }
  // Only a reachable index can list a doc. A cross-reference in a design note
  // or a pair of orphaned indexes pointing to one another cannot hide a gap.
  const listed = new Set(["docs/README.md"]);
  for (const file of listed) {
    for (const target of indexes.get(file) ?? []) listed.add(target);
  }
  return { broken, unlisted: docs.filter(f => !listed.has(f)) };
}

it("checks tracked Markdown links and coverage through the docs README indexes", () => {
  // Exact Git paths catch casing mistakes on macOS and exclude local drafts.
  const tracked = require("node:child_process").execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" });
  const files = new Set(tracked.split("\0").filter(Boolean));
  const fs = require("node:fs");
  expect(audit(files, f => fs.readFileSync(f, "utf8"))).toEqual({ broken: [], unlisted: [] });
});

it("follows nested indexes, ignores examples and reports both stale links and unlisted docs", () => {
  const pages: Record<string, string> = {
    "README.md": "[Docs](docs/)",
    "AGENTS.md": "[web](https://example.org/) [section](#section)",
    "docs/README.md": "[Guide][guide]\n\n[guide]: guide/README.md",
    "docs/guide/README.md": "[Index](../README.md) [Page](a%20b.md?x=1#start)",
    "docs/guide/a b.md": "`[example](fake.md)` [see](../other.md)\n```\n![example](x.png)\n```",
    "docs/other.md": "[old](gone.ts) ![missing](image.png)",
  };
  expect(audit(new Set(Object.keys(pages)), f => pages[f])).toEqual({
    broken: ["docs/other.md → docs/gone.ts", "docs/other.md → docs/image.png"],
    unlisted: ["docs/other.md"],
  });
});
