// run.mjs injects smoke and the current LoreWall filter into the bundle.
import { invoke, Channel } from "@tauri-apps/api/core";
import { EditorView } from "@codemirror/view";
import JSZip from "jszip";
import { useEditorStore } from "../../src/stores/editorStore";
import { countWords, extractHeadings } from "../../src/lib/fs/markdown";

const count = smoke ? 5 : 100;
const rounds = [];
const events = [];
const report = { agent: navigator.userAgent, rounds, events, supported: PerformanceObserver.supportedEntryTypes };
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const main = document.querySelector("main");

for (const type of ["longtask", "long-animation-frame"]) {
  if (!report.supported.includes(type)) continue;
  new PerformanceObserver(list => {
    for (const e of list.getEntries()) events.push(e.toJSON());
  }).observe({ type });
}

function check(ok, label) {
  if (!ok) throw new Error(label);
}

async function measure(name, fn) {
  for (let i = 0; i <= (smoke ? 1 : 3); i++) {
    document.title = name + " " + i;
    await wait(100);
    const start = performance.now();
    const metrics = await fn(i);
    const end = performance.now();
    rounds.push({ name, round: i, start, end, metrics });
  }
}

async function edit(size) {
  const paragraph = "# 标题\n" + ("文字".repeat(49) + "\n").repeat(10);
  const doc = paragraph.repeat(Math.ceil(size / paragraph.length)).slice(0, size);
  const view = new EditorView({ doc, parent: main });
  const store = useEditorStore.getState();
  check(store.filePath === null, "unexpected file");
  store.setContent(doc);
  await frame();
  const metrics = { frame: [], stringify: [], store: [] };
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    view.dispatch({ changes: { from: 10 + i, insert: "字" } });
    const before = performance.now();
    const text = view.state.doc.toString();
    const after = performance.now();
    store.setContent(text);
    metrics.store.push(performance.now() - after);
    metrics.stringify.push(after - before);
    metrics.frame.push((await frame()) - start);
  }
  const final = useEditorStore.getState();
  check(final.content.length === size + count && final.wordCount === countWords(final.content)
    && JSON.stringify(final.headings) === JSON.stringify(extractHeadings(final.content)), "stale statistics");
  view.destroy();
  return metrics;
}

async function search() {
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    name: "Name" + i, aliases: ["Alias" + i], summary: "样本".repeat(50) + "Group" + i % 100 + ".",
  }));
  const metrics = { frame: [], filter: [] };
  await frame();
  for (let i = 0; i < count; i++) {
    const term = ["Name9999", "alias1234", "Group42.", "absent", "Group"][i % 5];
    const start = performance.now();
    const matches = searchWall(rows, term);
    metrics.filter.push(performance.now() - start);
    check(matches.length === [1, 1, 100, 0, 10000][i % 5], "search mismatch");
    main.textContent = String(matches.length);
    metrics.frame.push((await frame()) - start);
  }
  main.textContent = "";
  return metrics;
}

async function ipc(name, task) {
  await measure(name, async i => {
    const native = invoke("pulse", { count });
    await wait(35);
    const start = performance.now();
    await task(i);
    const duration = performance.now() - start;
    return { duration: [duration], heartbeat: await native };
  });
}

// Like the pptx.rs unit fixture, include only the OOXML parts used by the parser.
async function presentation(n) {
  const zip = new JSZip();
  let ids = "", rels = "";
  for (let i = 1; i <= n; i++) {
    ids += '<p:sldId id="' + (255 + i) + '" r:id="rId' + i + '"/>';
    rels += '<Relationship Id="rId' + i + '" Target="slides/slide' + i + '.xml"/>';
    const body = "<a:p><a:r><a:t>Sample-" + i + "-" + "text".repeat(20) + "</a:t></a:r></a:p>";
    zip.file("ppt/slides/slide" + i + ".xml",
      '<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:txBody>' +
      body.repeat(20) + "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>");
  }
  zip.file("ppt/presentation.xml", '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>' +
    ids + "</p:sldIdLst></p:presentation>");
  zip.file("ppt/_rels/presentation.xml.rels", "<Relationships>" + rels + "</Relationships>");
  return zip.generateAsync({ type: "base64", compression: "DEFLATE" });
}

async function run() {
  report.version = await invoke("version");
  const dir = await invoke("root");
  const srcDir = dir + "/lore";
  const destZip = dir + "/sample.zip";
  const prefix = "fixture";
  const slides = smoke ? 3 : 500;
  const deck = await presentation(slides);
  await ipc("pptx", async () => {
    const text = await invoke("pptx_to_markdown", { data: deck, assetDir: "images" });
    check(text.markdown.includes("Sample-" + slides + "-"), "pptx content");
  });
  await measure("edit100k", () => edit(100000));
  await measure("edit1m", () => edit(1000000));
  await measure("search", search);
  await ipc("idle", async () => {});
  await ipc("hash", async () => {
    const rows = await invoke("lore_tree_hashes", { path: srcDir, onProgress: new Channel() });
    check(rows.length === (smoke ? 2 : 100), "hash count");
  });
  await ipc("zip", async () => {
    const files = await invoke("zip_dir_to_path", { srcDir, destZip, prefix });
    check(files === (smoke ? 200 : 10000), "zip count");
  });
  await ipc("unzip", async i => {
    const files = await invoke("unzip_from_path", { zipPath: destZip, destDir: dir + "/out" + i, prefix });
    check(files === (smoke ? 200 : 10000), "unzip count");
  });
  const rows = Array.from({ length: smoke ? 100 : 10000 }, (_, i) =>
    Array.from({ length: 10 }, (_, j) => ({ t: "n", v: i * 10 + j })));
  let bytes;
  await ipc("write", async () => {
    bytes = await invoke("xlsx_write_workbook", { sheets: [{ name: "Sample", rows }] });
  });
  const data = Array.from(atob(bytes), c => c.charCodeAt(0));
  await ipc("read", async () => {
    const text = await invoke("xlsx_to_markdown", { data });
    // xlsx.rs deliberately caps the Markdown preview at 5,000 rows.
    check(text.includes(smoke ? "999" : "49999"), "xlsx content");
    if (!smoke) check(text.includes("5000 more row(s) not shown"), "xlsx truncation");
  });
  await wait(100);
}

run().catch(e => { report.error = String(e); }).finally(() =>
  invoke("finish", { report: JSON.stringify(report) }));
