import test from "node:test";
import assert from "node:assert/strict";
import { area, lineCount } from "../lib/architecture-source.mjs";
import { check, refresh } from "../lib/architecture-inventory.mjs";

test("new production directories count, including declarative tables", () => {
  for (const path of ["src/new/data.ts", "src/features/new/view.tsx", "server/admin/js/routes.mjs",
    "server/src/new/mod.rs", "src-tauri/src/new/lib.rs", "src/lib/profile/model.ts"]) assert.ok(area(path));
  for (const path of ["src/__tests__/fixture.ts", "src/a.test.tsx", "src/new/b.spec.js", "src/lib/theme/contractData.ts",
    "src/lib/theme/fontPackData.ts", "src/new.d.ts", "src/base.css", "server/admin/index.html"]) assert.equal(area(path), undefined);
  assert.equal(lineCount("src/new.ts", "// comment\r\n\r\nconst x = 1;\r\n"), 3);
  assert.equal(lineCount("src/new.ts", "x\ny"), 2);
  assert.equal(lineCount("src/new.ts", ""), 0);
});

test("count production after inline Rust tests, including nested modules and string fixtures", () => {
  const source = [
    "fn before() {}", "#[cfg(test)]", "mod tests {",
    '  const XML: &str = r##" } " # { } "##;', "  /* } /* } */ } */",
    "  fn run<'a>(x: &'a str) { let c = '}'; } // }", "}",
    "fn after() {}", "  #[cfg(test)] mod inner { mod sub {} }",
    "#[cfg(test)]", "fn helper() {}", "fn last() {}",
  ];
  assert.equal(lineCount("src-tauri/src/foo.rs", source.join("\r\n")), 5);
  assert.throws(() => lineCount("server/src/foo.rs", "#[cfg(test)] mod unclosed {"));
});

const path = "src/large.ts";
const next = "src/new/location.ts";
const now = new Date("2026-01-01T10:30:00Z");
const entry = {
  owner: "reviewer", task: "phase 3", responsibility: "render", acceptance: "preview", status: "pending",
  lines: 1200, originalLines: 1200, originalPath: path,
};
const previous = { [path]: entry };
const base = new Map([[path, entry.lines]]);
function verify(files, rows, options = {}) {
  return check({ files, rows, base, previous, now, ...options });
}

test("a rewritten inventory cannot grant a new or increased allowance", () => {
  for (const old of [0, 999, 1000]) {
    const lines = Math.max(1000, old + 1);
    const forged = { [path]: { ...entry, lines, originalLines: lines } };
    const errors = verify(new Map([[path, lines]]), forged, { previous: {}, base: new Map([[path, old]]) });
    assert.match(errors.join(), /split/);
  }
  assert.deepEqual(verify(base, previous), []);
  assert.ok(verify(base, {}).length);
  assert.ok(verify(base, { [path]: { ...entry, originalLines: 1500 } }).length);
});

test("500-line threshold needs review metadata; annotations survive refresh", () => {
  const files = new Map([[next, 499]]);
  assert.deepEqual(refresh(files, {}, new Map()), {});
  files.set(next, 500);
  const rows = refresh(files, {}, new Map());
  assert.ok(verify(files, rows, { previous: {} }).length);
  Object.assign(rows[next], { owner: "team", responsibility: "table", acceptance: "data validation", note: "manual" });
  assert.deepEqual(verify(files, rows, { previous: {} }), []);
  assert.deepEqual(refresh(files, rows, new Map()), rows);
});

test("renames retain identity, not extra space; copies and ambiguous moves fail closed", () => {
  const moved = new Map([[next, path]]);
  const files = new Map([[next, 1199]]);
  const rows = refresh(files, previous, moved);
  assert.deepEqual(rows[next], { ...entry, lines: 1199 });
  assert.deepEqual(verify(files, rows, { moved }), []);
  assert.deepEqual(refresh(files, rows, moved), rows);
  assert.ok(verify(files, rows, { moved: new Map() }).length);
  const both = { ...previous, ...rows };
  assert.deepEqual(refresh(files, both, moved), { ...rows, [path]: { ...entry, lines: 0 } });
  assert.ok(verify(files, both, { moved }).length);
  files.set(next, 1201);
  assert.match(verify(files, refresh(files, rows, moved), { moved }).join(), /split/);
  files.set(path, 1200);
  assert.match(verify(files, { ...previous, [next]: { ...entry, originalPath: next, lines: 1201, originalLines: 1201 } }).join(), /split/);
});

test("shrink, split and removal permanently retire unused allowance", () => {
  for (const lines of [1150, 800, 0]) {
    const files = lines ? new Map([[path, lines], [next, 400]]) : new Map();
    const rows = refresh(files, previous, new Map());
    assert.equal(rows[path].lines, lines);
    assert.deepEqual(verify(files, rows), []);
    assert.match(verify(base, previous, { base: files, previous: rows }).join(), /split/);
  }
});

test("temporary exception must be bounded, documented, retired and never extended", () => {
  const files = new Map([[path, 1201]]);
  const exception = { owner: "team", reason: "migration", expires: "2026-01-10", cleanupPR: "#123", maxLines: 1201, returnTo: 1200 };
  const rows = { [path]: { ...entry, lines: 1201, exception } };
  assert.deepEqual(verify(files, rows), []);
  for (const patch of [{ reason: "" }, { cleanupPR: "" }, { expires: "2025-12-31" }, { expires: "2026-02-01" },
    { maxLines: 1300 }, { returnTo: 1201 }, { expires: "2026-02-30" }]) {
    assert.ok(verify(files, { [path]: { ...rows[path], exception: { ...exception, ...patch } } }).length);
  }
  const options = { base: files, previous: rows };
  const extended = { ...exception, expires: "2026-01-11" };
  assert.ok(verify(files, { [path]: { ...rows[path], exception: extended } }, options).length);
  assert.ok(verify(files, { [path]: { ...entry, lines: 1201 } }, options).length);
  assert.deepEqual(verify(base, previous, options), []);
});
