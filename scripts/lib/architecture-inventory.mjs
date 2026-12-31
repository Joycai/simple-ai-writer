// Inventory entries describe the work. Only measured base source grants
// grandfathered size. Retired entries stay visible but confer no allowance.
const tracked = 500;
const limit = 1000;
const required = ["owner", "responsibility", "task", "acceptance", "status"];

export function refresh(files, existing, moved, previous = {}) {
  const rows = new Map(Object.entries(existing));
  for (const [path, lines] of files) {
    const old = moved.get(path);
    if (old && rows.has(old) && !files.has(old) && !rows.has(path)) {
      rows.set(path, rows.get(old));
      rows.delete(old);
    }
    if (lines < tracked && !rows.has(path)) continue;
    const row = rows.get(path) ?? previous[old ?? path] ?? {
      originalPath: path, originalLines: lines,
      owner: "", responsibility: "", task: "阶段 3 · 职责复核", acceptance: "", status: "待审",
    };
    rows.set(path, { ...row, lines });
  }
  for (const [path, row] of rows) {
    if (!files.has(path)) rows.set(path, { ...row, lines: 0 });
  }
  return Object.fromEntries([...rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function filled(value) {
  return typeof value === "string" && !!value.trim();
}

function validException(entry, lines, today) {
  if (!entry || !["owner", "reason", "cleanupPR"].every(key => filled(entry[key]))) return false;
  const until = Date.parse(entry.expires);
  return Number.isFinite(until) && new Date(until).toISOString().slice(0, 10) === entry.expires
    && until >= today && until <= today + 30 * 86400000
    && Number.isSafeInteger(entry.maxLines) && entry.maxLines === lines;
}

export function check({ files, rows, base, moved = new Map(), previous = {}, now = new Date() }) {
  const problems = [];
  const today = Date.parse(now.toISOString().slice(0, 10));
  const expected = refresh(files, rows, moved, previous);
  for (const [path, item] of Object.entries(expected)) {
    const row = rows[path];
    if (!row || row.lines !== item.lines) problems.push(path + ": stale or missing inventory, run --write");
    if (!row || required.some(key => !filled(row[key]))) problems.push(path + ": incomplete review metadata");
    if (!row) continue;
    const old = moved.get(path) ?? path;
    const original = previous[old];
    if (old !== path && Object.hasOwn(rows, old)) problems.push(path + ": conflicting rename, reconcile review metadata");
    if (!filled(row.originalPath) || !Number.isSafeInteger(row.originalLines) || row.originalLines < tracked
      || (original && (original.originalPath !== row.originalPath || original.originalLines !== row.originalLines))
      || (!original && (row.originalPath !== path || row.originalLines !== item.lines))) {
      problems.push(path + ": invalid original measurement");
    }
    const allowance = base.get(old) ?? 0;
    const ceiling = Math.min(allowance, original?.exception?.returnTo ?? allowance);
    const growth = item.lines >= limit && item.lines > ceiling;
    if (row.exception !== undefined) {
      if (!growth || !validException(row.exception, item.lines, today)
        || row.exception.returnTo !== ceiling
        || (original?.exception && row.exception.expires > original.exception.expires)) {
        problems.push(path + ": invalid, expired or obsolete exception");
      }
    } else if (growth) {
      problems.push(path + ": " + ceiling + " -> " + item.lines + " lines, split or register a time-limited exception");
    }
  }
  const destinations = new Map([...moved].map(([path, old]) => [old, path]));
  for (const path of Object.keys(previous)) {
    const next = destinations.get(path) ?? path;
    if (!Object.hasOwn(rows, next)) problems.push(path + ": missing historical record");
  }
  return problems;
}
