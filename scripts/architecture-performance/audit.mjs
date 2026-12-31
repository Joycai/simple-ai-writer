// Run from the repo root. Instrument a disposable copy, never the shipped server.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { dirname, join, resolve } from "node:path";

const baseline = "0790cc5177467b762cc807d65532eccb43693936";
const home = resolve("architecture-performance.local");
mkdirSync(home, { recursive: true });
const work = mkdtempSync(join(home, "audit-"));
console.log(work);
const command = (exe, args) => execFileSync(exe, args, { encoding: "utf8" }).trim();
const env = {
  baseline, commit: command("git", ["rev-parse", "HEAD"]), rust: command("rustc", ["-V"]),
  node: process.version, os: release(), cpu: cpus()[0].model.trim(),
  modified: command("git", ["status", "--short", "--", "server", "scripts/architecture-performance/audit*"]),
};
const paths = command("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--",
  "server/src/*.rs", "server/admin/app.css", "server/admin/app.js", "server/admin/index.html",
  "server/icons", "server/build.rs", "server/Cargo.lock", "server/Cargo.toml"]);
for (const source of paths.split(/\r?\n/)) {
  const dest = join(work, source.slice("server/".length));
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(source, dest);
}
const read = name => readFileSync(join(work, "src", name + ".rs"), "utf8");
const write = (name, body) => writeFileSync(join(work, "src", name + ".rs"), body);
function inject(source, pattern, replacement) {
  const changed = source.replace(pattern, replacement);
  if (changed === source) throw new Error("Probe injection failed for " + pattern);
  return changed;
}
const old = command("git", ["show", baseline + ":server/src/audit.rs"]);
const wait = "crate::routes::audit_delay(); ";
write("baseline", inject(old, "if file.write_all(line.as_bytes())", wait + "$&"));
write("audit/writer", inject(read("audit/writer"), "file.write_all(&line)?;", wait + "$&"));
write("lib", inject(read("lib"), "let state = Arc::new(AppState {", "$& baseline: None,")
  + "\n#[allow(dead_code)] mod baseline;\n");
const routes = inject(read("routes"), "pub struct AppState {", "$& pub baseline: Option<crate::baseline::AuditLog>,");
const getEntry = /async fn get_entry\([\s\S]*?\n\}/;
write("routes", inject(routes, getEntry, block => {
  const start = block.indexOf("let event = crate::audit::EntryLog");
  const send = "state.audit.entry(event).await;";
  const end = block.indexOf(send, start);
  if (start < 0 || end < 0) throw new Error("Handler changed");
  const current = block.slice(start, end + send.length);
  const previous = current.replace("crate::audit::", "crate::baseline::").replace(send, "old.entry(event);");
  return block.replace(current, "if let Some(old) = &state.baseline { " + previous + " } else { " + current + " }");
}) + "\n" + readFileSync(new URL("audit.rs", import.meta.url), "utf8"));
const report = execFileSync("cargo", [
  "test", "--offline", "--locked", "--target-dir", resolve("server/target"), "--lib", "b3_probe", "--", "--nocapture",
], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const runs = report.split(/\r?\n/).filter(s => s.startsWith("{")).map(s => JSON.parse(s));
if (runs.length !== 22) throw new Error("Missing samples");
const summary = runs.filter(row => row.round).map(({ latency, ...row }) => ({
  ...row, p95: latency.toSorted((a, b) => a - b)[Math.ceil(latency.length * 0.95) - 1],
}));
writeFileSync(join(work, "samples.json"), JSON.stringify({ env, runs }));
writeFileSync(join(work, "summary.json"), JSON.stringify({ env, summary }, null, 2));
console.table(summary);
