import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { area, commit, git, renames, scan } from "./lib/architecture-source.mjs";
import { check, refresh } from "./lib/architecture-inventory.mjs";

const inventory = "scripts/architecture-inventory.json";
const { values: { ref, base, write } } = parseArgs({
  options: { ref: { type: "string" }, base: { type: "string" }, write: { type: "boolean" } },
});
if (ref && (base || write)) throw new Error("--ref is a read-only report; use --base to check the worktree");

function report(name, files) {
  const groups = new Map();
  for (const [path, lines] of files) {
    for (const group of [area(path), "total"]) {
      const stats = groups.get(group) ?? { files: 0, ">=500": 0, ">=1000": 0 };
      stats.files++;
      if (lines >= 500) stats[">=500"]++;
      if (lines >= 1000) stats[">=1000"]++;
      groups.set(group, stats);
    }
  }
  console.log(name);
  console.table(Object.fromEntries(groups));
}

if (ref) {
  const sha = commit(ref);
  report(sha, scan(sha));
} else {
  const files = scan();
  report("worktree", files);
  const sha = commit(base ?? "HEAD");
  const baseline = scan(sha);
  report(sha, baseline);
  const moved = renames(sha);
  const previous = git(["ls-tree", sha, "--", inventory]).length
    ? JSON.parse(git(["show", sha + ":" + inventory]).toString()) : {};
  let rows = existsSync(inventory) ? JSON.parse(readFileSync(inventory, "utf8")) : {};
  if (write) {
    rows = refresh(files, rows, moved, previous);
    writeFileSync(inventory, JSON.stringify(rows, null, 2) + "\n");
  }
  const problems = check({ files, rows, base: baseline, previous, moved });
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
