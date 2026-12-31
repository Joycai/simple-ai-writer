import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { area } from "./architecture-source.mjs";

// Use the same parser Vite has installed, including under pnpm's isolated layout.
const vite = createRequire(import.meta.url).resolve("vite");
const { parseAst } = await import(pathToFileURL(createRequire(vite).resolve("rolldown/parseAst")));

const functions = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function scriptFunctions(path, source, record) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  // Rolldown positions and JS strings both count UTF-16 code units.
  function line(offset) {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function walk(node, depth = 0, label = "", methodStart) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth, label);
      return;
    }
    if (node.type === "VariableDeclarator") label = node.id.name ?? label;
    if (node.type === "Property" || node.type === "MethodDefinition") {
      label = node.key.name ?? node.key.value ?? label;
    }
    if (node.type === "CallExpression" && !label) {
      label = node.callee.name ?? node.callee.property?.name ?? "";
    }
    if (functions.has(node.type) && node.body) {
      record(path, line(methodStart ?? node.start), line(node.end - 1), depth, node.id?.name ?? (label || "<anonymous>"));
      depth++;
      label = "";
    }
    for (const [key, child] of Object.entries(node)) {
      const isMethod = key === "value" && (node.method || node.type === "MethodDefinition");
      if (child && typeof child === "object") walk(child, depth, label, isMethod ? node.start : undefined);
    }
  }

  const lang = extname(path).slice(1).replace(/^[mc]/, "");
  walk(parseAst(source, { lang }, path));
}

function rustFunctions(paths, files, record) {
  if (!paths.length) return;
  const sources = paths.map(path => {
    const source = files.get(path);
    if (source.includes("\0")) throw new Error("NUL byte in Rust source: " + path);
    return source;
  });
  const result = execFileSync("cargo", [
    "run", "--locked", "--quiet", "--manifest-path", "scripts/function-audit/Cargo.toml",
  ], { input: sources.join("\0") + "\0", encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  for (const row of result.split(/\r?\n/).filter(Boolean)) {
    const [i, start, end, depth, name] = row.split("\t");
    record(paths[i], Number(start), Number(end), Number(depth), name);
  }
}

/** The review boundary is strictly more than 100 physical lines, including
 * internal comments and blanks. Nested functions have their own review. */
export function longFunctions(files) {
  const found = new Map();
  const rust = [];
  function record(path, start, end, depth, name) {
    if (!path || !name || !(end >= start && start >= 1 && depth >= 0)) throw new Error("Invalid function span");
    if (end - start < 100) return;
    const span = path + ":" + start + "-" + end;
    if (!found.has(span)) found.set(span, { path, start, end, depth, name, lines: end - start + 1 });
  }
  for (const [path, source] of files) {
    if (path.endsWith(".rs")) rust.push(path);
    else scriptFunctions(path, source, record);
  }
  rustFunctions(rust, files, record);
  const order = [...found.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start || b.end - a.end);
  const groups = new Map();
  for (const row of order) {
    const base = row.path + ":" + row.name;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(row);
  }
  const indexed = new Map();
  for (const [base, group] of groups) {
    for (const [i, row] of group.entries()) {
      const key = group.length > 1 ? base + "#" + (i + 1) : base;
      if (indexed.has(key)) throw new Error("Ambiguous function label: " + key);
      const body = files.get(row.path).split(/\r?\n/).slice(row.start - 1, row.end).join("\n");
      const digest = createHash("sha256").update(body).digest("hex").slice(0, 20);
      indexed.set(key, { ...row, digest });
    }
  }
  return indexed;
}

export function summarize(rows) {
  const result = {};
  for (const { path, lines, depth } of rows.values()) {
    for (const key of [area(path), "total"]) {
      const stats = result[key] ??= { count: 0, nested: 0, over300: 0, max: 0, files: new Set() };
      stats.count++;
      if (depth) stats.nested++;
      if (lines > 300) stats.over300++;
      stats.max = Math.max(stats.max, lines);
      stats.files.add(path);
    }
  }
  for (const stats of Object.values(result)) stats.files = stats.files.size;
  return result;
}
