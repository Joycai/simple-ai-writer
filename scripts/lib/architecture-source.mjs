import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";

const roots = ["src", "src-tauri/src", "server/src", "server/admin"];
const generated = new Set(["src/lib/theme/contractData.ts", "src/lib/theme/fontPackData.ts"]);

export function area(path) {
  if (generated.has(path) || /\/__tests__\/|\.(test|spec)\.[^/]+$|\.d\.[cm]?ts$/.test(path)) return;
  if (!/\.(?:[mc]?[jt]sx?|rs)$/.test(path)) return;
  return ["src/lib", "src/stores", ...roots].find(root => path.startsWith(root + "/"));
}

// Match braces only in Rust code. In particular, a raw XML fixture, nested
// comment or lifetime inside a test must not hide the rest of the module.
function rustCode(text) {
  const tokens = /\/\/[^\n]*|\/\*|(?:br|cr|r)(#*)"|'(?:\\[^\n]|[^'\\\n])'|"(?:\\[\s\S]|[^"\\])*"/g;
  const pieces = [];
  let last = 0;
  for (let match; (match = tokens.exec(text));) {
    if (match[0] === "/*") {
      const markers = /\/\*|\*\//g;
      markers.lastIndex = tokens.lastIndex;
      let depth = 1;
      while (depth) {
        const next = markers.exec(text);
        if (!next) throw new Error("Unclosed Rust block comment");
        depth += next[0] === "/*" ? 1 : -1;
      }
      tokens.lastIndex = markers.lastIndex;
    } else if (match[1] !== undefined) {
      const end = '"' + match[1];
      const close = text.indexOf(end, tokens.lastIndex);
      if (close === -1) throw new Error("Unclosed Rust raw string");
      tokens.lastIndex = close + end.length;
    }
    pieces.push(text.slice(last, match.index), text.slice(match.index, tokens.lastIndex).replace(/[^\n]/g, " "));
    last = tokens.lastIndex;
  }
  return pieces.join("") + text.slice(last);
}

export function lineCount(path, text) {
  const total = (text.match(/\n/g)?.length ?? 0) + Number(!!text && !text.endsWith("\n"));
  if (!path.endsWith(".rs") || !text.includes("cfg")) return total;
  const code = rustCode(text);
  const tests = /^[ \t]*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/gm;
  let excluded = 0;
  for (let match; (match = tests.exec(code));) {
    let depth = 1;
    let i = tests.lastIndex;
    for (; depth && i < code.length; i++) {
      if (code[i] === "{") depth++;
      if (code[i] === "}") depth--;
    }
    if (depth) throw new Error("Unclosed Rust test module in " + path);
    // Keep a closing line shared with production code.
    excluded += (code.slice(match.index, i).match(/\n/g)?.length ?? 0)
      + Number(/^[ \t\r]*(?:\n|$)/.test(code.slice(i)));
    tests.lastIndex = i;
  }
  return total - excluded;
}

export function git(args, input) {
  return execFileSync("git", args, { input, maxBuffer: 128 * 1024 * 1024, windowsHide: true });
}

export function commit(ref) {
  return git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).toString().trim();
}

// One batch, including on Windows. Parse blob lengths in bytes, not UTF-16.
function snapshot(sha) {
  const blobs = git(["ls-tree", "-rz", sha, "--", ...roots]).toString().split("\0")
    .map(row => row.match(/^\d+ blob (\w+)\t([\s\S]+)$/))
    .filter(row => row && area(row[2]));
  const data = git(["cat-file", "--batch"], blobs.map(row => row[1] + "\n").join(""));
  let cursor = 0;
  return new Map(blobs.map(([, id, path]) => {
    const start = data.indexOf(10, cursor) + 1;
    const [hash, kind, size] = data.toString("ascii", cursor, start - 1).split(" ");
    if (id !== hash || kind !== "blob" || !/^\d+$/.test(size)) throw new Error("Missing blob " + path);
    cursor = start + Number(size) + 1;
    return [path, data.toString("utf8", start, cursor - 1)];
  }));
}

/** The file ratchet and function review must inspect the same production sources. */
export function sources(sha) {
  if (sha) return snapshot(sha);
  const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots]);
  const contents = new Map();
  for (const path of files.toString().split("\0")) {
    if (!area(path)) continue;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue; // Deleted in the worktree, still present in the index.
    if (!stat.isFile()) throw new Error("Expected a regular source file: " + path);
    contents.set(path, readFileSync(path, "utf8"));
  }
  return contents;
}

export function scan(sha) {
  return new Map(Array.from(sources(sha), ([path, text]) => [path, lineCount(path, text)]));
}

export function renames(base) {
  const parts = git(["diff", "--name-status", "--diff-filter=R", "--find-renames=50%", "-z", base, "--", ...roots])
    .toString().split("\0");
  const map = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const old = parts[i + 1], path = parts[i + 2];
    if (area(old) && area(path)) map.set(path, old);
  }
  return map;
}
