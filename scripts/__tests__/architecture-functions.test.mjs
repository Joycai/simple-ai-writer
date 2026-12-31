import assert from "node:assert/strict";
import test from "node:test";
import { longFunctions, summarize } from "../lib/architecture-functions.mjs";
import { refreshReviews, reviewErrors } from "../lib/function-reviews.mjs";

const pad = (n, text = "// line") => (text + "\n").repeat(n);
const method = (name, size = 101) => "function " + name + "() {\n" + pad(size - 2) + "}\n";
const scan = (code, path = "src/module.ts") => longFunctions(new Map([[path, code]]));
const complete = rows => Object.fromEntries([...rows].map(([key, { lines, digest }]) => [
  key, { lines, digest, responsibility: key, decision: "Single purpose", verification: "Unit check" },
]));

test("counts signature through closing line, including blanks and comments inside, not leading docs", () => {
  const code = "// 标题😀\n" + method("short", 100) + "class Box {\n  open() {\n" + pad(99, "") + "}\n}";
  const rows = scan(code);
  assert.equal(rows.size, 1);
  const item = rows.get("src/module.ts:open");
  assert.equal(item.start, 103);
  assert.equal(item.lines, 101);
  assert.equal(item.end, 203);
});

test("nested TSX callbacks and anonymous siblings have distinct identities", () => {
  const code = "const render = () => (<>\n{list.map(x => {\n" + pad(99) +
    "})}\n</>);\n" + ("(() => {\n" + pad(99) + "})();\n").repeat(2);
  const rows = scan(code, "src/view.tsx");
  assert.deepEqual([...rows.keys()], [
    "src/view.tsx:render", "src/view.tsx:map", "src/view.tsx:<anonymous>#1", "src/view.tsx:<anonymous>#2",
  ]);
  assert.equal(summarize(rows).total.nested, 1);
});

test("Rust uses parsed spans, skips tests mid-file, retains methods and nested closures", () => {
  const body = " {\n" + pad(98) + 'let _ = r#"}"#;\n}\n';
  const source = "#[cfg(test)] mod helpers { fn fake()" + body + "}\n#[tokio::test] async fn fixture()" +
    body + "#[cfg(test)] impl Test { fn skip()" + body + "}\nimpl Real { fn read(&self)" + body +
    " }\nfn after() {\nlet x = ||" + body + ";\n}\n";
  const rows = scan(source, "server/src/sample.rs");
  assert.deepEqual([...rows.keys()], ["server/src/sample.rs:read", "server/src/sample.rs:after", "server/src/sample.rs:<closure>"]);
  assert.equal(rows.get("server/src/sample.rs:read").lines, 101);
  assert.equal(rows.get("server/src/sample.rs:<closure>").depth, 1);
});

test("review survives line drift and CRLF, changed bodies require explicit re-review", () => {
  const old = complete(scan(method("send")));
  const moved = scan(("\n" + method("send")).replaceAll("\n", "\r\n"));
  assert.deepEqual(reviewErrors(moved, old), []);
  const edited = scan(method("send").replace("// line", "call();"));
  const updated = refreshReviews(edited, old);
  const entry = updated["src/module.ts:send"];
  assert.equal(entry.decision, "Single purpose");
  assert.equal(entry.needsReview, true);
  assert.match(reviewErrors(edited, updated)[0], /changed/);
  delete entry.needsReview;
  assert.deepEqual(reviewErrors(edited, updated), []);
});

test("refresh does not carry a sibling review over to a newly inserted callback", () => {
  const same = "list.map(x => {\n" + pad(99) + "});\n";
  const before = complete(scan(same));
  const after = scan(same.replace("// line", "work(x);") + same);
  const next = refreshReviews(after, before);
  assert.equal(next["src/module.ts:map#1"].decision, "");
  assert.equal(next["src/module.ts:map#2"].decision, "Single purpose");
  assert.equal(reviewErrors(after, next).length, 1);
});

test("deletion, rename, missing review, duplicate notes and stale baseline references fail closed", () => {
  const before = scan(method("prior"));
  const after = scan(method("next") + method("second"));
  assert.equal(reviewErrors(after, complete(before)).length, 3);
  const reviews = refreshReviews(after, complete(before));
  assert.equal(reviewErrors(after, reviews).length, 2);
  const valid = complete(after);
  const entry = valid["src/module.ts:next"];
  entry.previous = "src/module.ts:prior";
  assert.deepEqual(reviewErrors(after, valid, before), []);
  entry.previous = "missing";
  entry.responsibility = valid["src/module.ts:second"].responsibility;
  assert.equal(reviewErrors(after, valid, before).length, 2);
});
