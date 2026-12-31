import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { commit, sources } from "./lib/architecture-source.mjs";
import { longFunctions, summarize } from "./lib/architecture-functions.mjs";
import { refreshReviews, reviewErrors } from "./lib/function-reviews.mjs";

const inventory = "scripts/architecture-functions.json";
const { values: { ref, base, write, list } } = parseArgs({
  options: {
    ref: { type: "string" }, base: { type: "string" },
    write: { type: "boolean" }, list: { type: "boolean" },
  },
});
if (ref && (base || write)) throw new Error("--ref is read-only");

function report(sha) {
  const current = longFunctions(sources(sha));
  console.log(sha ?? "worktree");
  console.table(summarize(current));
  return current;
}

const current = report(ref ? commit(ref) : undefined);
const baseline = base ? report(commit(base)) : undefined;
let reviews = {};
if (!ref) {
  reviews = JSON.parse(readFileSync(inventory, "utf8"));
  if (write) {
    reviews = refreshReviews(current, reviews);
    writeFileSync(inventory, JSON.stringify(reviews, null, 2) + "\n");
  }
  const problems = reviewErrors(current, reviews, baseline);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}

const matched = new Set();
for (const [key, row] of current) {
  const previous = reviews[key]?.previous ?? key;
  const before = baseline?.get(previous);
  if (before) matched.add(previous);
  if (list) {
    const from = before ? " ← " + previous + ":" + before.start + " (" + before.lines + ")" : "";
    console.log(key + ":" + row.start + "-" + row.end + " depth=" + row.depth + from);
  }
}
if (baseline) {
  for (const key of baseline.keys()) if (!matched.has(key)) console.log("No longer above cutoff or retired: " + key);
}
