// Windows probe. Run from the repository root after pnpm install and cargo build.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { limitIO } from "./limit-io.mjs";

if (process.platform !== "win32") throw new Error("This probe targets Windows WebView2.");
const harvester = process.argv.includes("--harvester-only");
const smoke = process.argv.includes("--smoke");
const ioWait = process.argv.includes("--io-wait");
const editorOnly = process.argv.includes("--editor-only");
const xlsxOnly = process.argv.includes("--xlsx-only");
const throttle = process.argv.includes("--throttle");
if (ioWait && throttle) throw new Error("Use only one I/O simulation");
const ipcOnly = process.argv.includes("--ipc-only") || ioWait || throttle;
const wallModes = ["grid", "table"].filter(view => process.argv.includes("--wall-" + view));
const wallMode = wallModes[0];
const wallBaseline = !!wallMode && process.argv.includes("--wall-baseline");
if ([harvester, editorOnly, ipcOnly, xlsxOnly, ...wallModes].filter(Boolean).length > 1) throw new Error("Select a single probe mode");
const home = resolve("architecture-performance.local");
mkdirSync(home, { recursive: true });
const dir = mkdtempSync(join(home, "run-"));
console.log(dir);
const read = path => readFileSync(path, "utf8");
const write = (name, text) => writeFileSync(join(dir, name), text);
const command = (exe, args) => execFileSync(exe, args, { encoding: "utf8" }).trim();
const env = {
  commit: command("git", ["rev-parse", "HEAD"]), cpu: cpus()[0].model.trim(), os: release(),
  harvester, throttle, node: process.version, rust: command("rustc", ["-V"]), smoke, ioWait, editorOnly, ipcOnly, xlsxOnly, wallMode, wallBaseline,
  modified: command("git", ["diff", "--name-only", "HEAD", "--", "src-tauri/src", "src/stores/editorStore.ts",
    "src/lib/fs/markdown.ts", "src/components/editor/CodeEditor.tsx", "src/lib/xlsx/write.ts", "src/lib/import/xlsx.ts",
    "src/components/lore", "src/lib/lore/wallSearch.ts"]),
};
write("environment.json", JSON.stringify(env, null, 2));
for (const folder of ["src", "icons", "data", "profile"]) mkdirSync(join(dir, folder));
for (const file of ["icons/icon.ico", "icons/icon.png", "build.rs", "Cargo.lock"])
  copyFileSync("src-tauri/" + file, join(dir, file));
// Keep the locked dependency graph and compiler profile. Never link the application entry point.
write("Cargo.toml", read("src-tauri/Cargo.toml").replace(/\[lib\][\s\S]*?\[build-dependencies\]/,
  '[[bin]]\nname = "architecture-probe"\npath = "src/main.rs"\n\n[build-dependencies]'));
for (const module of ["scope", "blocking", "lorehash", "transfer", "xlsx", "xlsx_write", "pptx"])
  copyFileSync("src-tauri/src/" + module + ".rs", join(dir, "src", module + ".rs"));
if (ioWait) {
  // Inject latency only into the private copy at the actual command path check.
  const scope = read(join(dir, "src/scope.rs"));
  const check = "pub fn check(&self, path: &str) -> Result<(), String> {";
  if (!scope.includes(check)) throw new Error("Review the scope delay injection point");
  write("src/scope.rs", scope.replace(check, check + "\n        std::thread::sleep(std::time::Duration::from_millis(250));"));
}
copyFileSync("scripts/architecture-performance/main.rs", join(dir, "src/main.rs"));
if (throttle) limitIO(path => read(join(dir, path)), write);
copyFileSync("scripts/architecture-performance/wall.js", join(dir, "wall.js"));
const security = harvester ? JSON.parse(read("src-tauri/tauri.conf.json")).app.security : undefined;
write("tauri.conf.json", JSON.stringify({
  identifier: "local.architecture.probe", productName: "Architecture Probe",
  build: { frontendDist: "dist" }, app: { windows: [], security },
}));
write("index.html", '<!doctype html><meta charset="utf-8"><main></main><script type="module" src="./probe.js"></script>');
if (harvester) copyFileSync("scripts/architecture-performance/harvester.js", join(dir, "probe.js"));
else write("probe.js", "const {smoke, editorOnly, ipcOnly, ioWait, xlsxOnly, wallMode, wallBaseline, throttle} = " + JSON.stringify({smoke, editorOnly, ipcOnly, ioWait, xlsxOnly, wallMode, wallBaseline, throttle}) +
  ";\n" + read("scripts/architecture-performance/probe.js"));
await build({ root: dir, configFile: false, envDir: false, base: "./", logLevel: "warn",
  css: { transformer: "lightningcss", lightningcss: { cssModules: { animation: false } } },
  resolve: { alias: [{ find: /^katex$/, replacement: "katex/dist/katex.mjs" }] },
});
const target = resolve("src-tauri/target");
execFileSync("cargo", ["build", "--offline", "--locked", "--target-dir", target, "--bin", "architecture-probe"],
  { cwd: dir, stdio: "inherit", windowsHide: true });
const lore = join(dir, "data", "lore", "fixture");
for (let i = 0; !harvester && !editorOnly && !xlsxOnly && !wallMode && i < (smoke ? 2 : 100); i++) {
  const entry = join(lore, String(i));
  mkdirSync(entry, { recursive: true });
  for (let j = 0; j < 100; j++) writeFileSync(join(entry, j + ".md"), (i + ":" + j).padEnd(1024, "a"));
}
execFileSync(join(target, "debug", "architecture-probe.exe"), [], {
  cwd: dir, stdio: "inherit", windowsHide: true, timeout: wallMode ? 900000 : 300000,
  env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(dir, "profile") },
});
const result = JSON.parse(read(join(dir, "result.json")));
if (result.error) throw new Error(result.error);
if (harvester) {
  console.log(result);
  process.exit(0);
}
console.log(env, result.version, result.agent);
// Export numeric samples only. Do not publish a WebView profile or an absolute file path.
const samples = result.rounds.filter(r => r.round).map(({ name, round, metrics, start, end }) => ({
  name, round, metrics, events: result.events
    .filter(e => e.startTime >= start && e.startTime < end)
    .map(e => [e.entryType, e.startTime - start, e.duration]),
}));
const roundNumber = (_, value) => typeof value === "number" ? +value.toFixed(4) : value;
write("samples.json", JSON.stringify({ ...env, version: result.version, samples },
  roundNumber, 2).replace(/\[\s+([\d.,\s]+?)\s+\]/g, (_, values) => "[" + values.replace(/\s/g, "") + "]") + "\n");
for (const { name, round, metrics, start, end } of result.rounds) {
  if (!round) continue;
  const long = result.events.filter(e => e.entryType === "longtask" && e.startTime >= start && e.startTime < end);
  console.log(name, round, "long tasks:", long.length, Object.fromEntries(Object.entries(metrics).map(([key, values]) => {
    const sorted = values.toSorted((a, b) => a - b);
    return [key, [sorted.length, sorted[Math.ceil(sorted.length * .95) - 1], sorted.at(-1)]];
  })));
}
