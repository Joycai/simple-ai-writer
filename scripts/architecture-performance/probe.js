import { wallSearch } from "../../src/lib/lore/wallSearch";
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

async function edit(size, react) {
  const paragraph = "# 标题\n" + ("文字".repeat(49) + "\n").repeat(10);
  const doc = paragraph.repeat(Math.ceil(size / paragraph.length)).slice(0, size);
  const store = useEditorStore.getState();
  check(store.filePath === null, "unexpected file");
  store.setContent(doc);
  const initial = countWords(doc);
  const loaded = performance.now();
  while (useEditorStore.getState().wordCount !== initial) {
    check(performance.now() - loaded < 2000, "initial stats timeout");
    await frame();
  }
  const mounted = react ? await mountEditor() : null;
  const view = mounted ? useEditorStore.getState().editorView : new EditorView({ doc, parent: main });
  await frame();
  const metrics = react ? { frame: [], stats: [] } : { frame: [], stats: [], stringify: [], store: [] };
  const starts = [];
  const unsubscribe = useEditorStore.subscribe(state => {
    const applied = state.wordCount - initial;
    const now = performance.now();
    while (metrics.stats.length < Math.min(starts.length, applied)) {
      metrics.stats.push(now - starts[metrics.stats.length]);
    }
  });
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    starts.push(start);
    view.dispatch({ changes: { from: 10 + i, insert: "字" } });
    if (!react) {
      const before = performance.now();
      const text = view.state.doc.toString();
      const after = performance.now();
      store.setContent(text);
      metrics.store.push(performance.now() - after);
      metrics.stringify.push(after - before);
    }
    check(useEditorStore.getState().content.length === size + i + 1, "stale content");
    metrics.frame.push((await frame()) - start);
  }
  while (metrics.stats.length < count && performance.now() - starts.at(-1) < 2000) await frame();
  unsubscribe();
  check(metrics.stats.length === count, "statistics timeout");
  const final = useEditorStore.getState();
  check(final.content.length === size + count && final.wordCount === countWords(final.content)
    && JSON.stringify(final.headings) === JSON.stringify(extractHeadings(final.content)), "stale statistics");
  if (mounted) mounted.unmount();
  else view.destroy();
  return metrics;
}

async function mountEditor() {
  const { createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const { CodeEditor } = await import("../../src/components/editor/CodeEditor");
  function Editor() {
    const value = useEditorStore(s => s.content);
    const onChange = useEditorStore(s => s.setContent);
    return createElement(CodeEditor, { value, onChange });
  }
  const root = createRoot(main);
  flushSync(() => root.render(createElement(Editor)));
  return root;
}

async function search() {
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    name: "Name" + i, aliases: ["Alias" + i], summary: "样本".repeat(50) + "Group" + i % 100 + ".",
  }));
  const searchWall = wallSearch(rows);
  const metrics = { frame: [], filter: [] };
  await frame();
  for (let i = 0; i < count; i++) {
    const term = ["Name9999", "alias1234", "Group42.", "absent", "Group"][i % 5];
    const start = performance.now();
    const matches = searchWall(term);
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
    const ready = new Channel();
    const started = new Promise(resolve => { ready.onmessage = resolve; });
    const native = invoke("pulse", { count, ready });
    await Promise.race([started, native]);
    await wait(35);
    const start = performance.now();
    let duration, extra;
    try { extra = await task(i); duration = performance.now() - start; }
    finally { await invoke("stop_pulse"); }
    const heartbeat = await native;
    check(heartbeat.reduce((a,b) => a+b, 0) >= duration, "incomplete heartbeat");
    return { duration: [duration], heartbeat, ...extra };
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
  if (wallMode) {
    const { measureWall } = await import("./wall.js");
    return measureWall({ main, wallMode, wallBaseline, measure, check, count, frame, wait });
  }
  if (xlsxOnly) return spreadsheets();
  const dir = await invoke("root");
  const srcDir = dir + "/lore";
  const destZip = dir + "/sample.zip";
  const prefix = "fixture";
  if (!ipcOnly) {
    await measure("edit100k", () => edit(100000, false));
    await measure("edit1m", () => edit(1000000, false));
    await measure("react100k", () => edit(100000, true));
    await measure("react1m", () => edit(1000000, true));
    if (editorOnly) return;
    await measure("search", search);
  }
  const slides = smoke ? 3 : 500;
  const deck = await presentation(slides);
  if (ioWait) {
    await invoke("write_deck", { data: deck });
    await ipc("page", async () => {
      const page = await invoke("pptx_read_slides", { path: dir + "/deck.pptx", startSlide: slides });
      check(page.markdown.includes("Sample-" + slides + "-"), "pptx page");
    });
    await ipc("entry", async () => {
      const hash = await invoke("lore_entry_hash", { path: srcDir + "/fixture/0" });
      check(hash.length === 64, "entry hash");
    });
  } else if (!throttle) {
    await ipc("pptx", async () => {
      const text = await invoke("pptx_to_markdown", { data: deck, assetDir: "images" });
      check(text.markdown.includes("Sample-" + slides + "-"), "pptx content");
    });
  }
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
  if (ioWait || throttle) return;
  await spreadsheets();
}

async function spreadsheets() {
  const rows = Array.from({ length: smoke ? 100 : 10000 }, (_, i) =>
    Array.from({ length: 10 }, (_, j) => ({ t: "n", v: i * 10 + j })));
  const args = { sheets: [{ name: "Sample", rows, header: false }] };
  const encoder = new TextEncoder();
  if (xlsxOnly) {
    const raw = encoder.encode(JSON.stringify(args));
    await ipc("jsonTransport", async () => check(!(await invoke("raw_body", args)), "expected json"));
    await ipc("binaryTransport", async () => check(await invoke("raw_body", raw), "expected bytes"));
    await ipc("legacyWrite", async () => check((await invoke("xlsx_write_workbook", args)).length, "legacy invocation"));
  }
  let bytes;
  await ipc("write", async () => {
    const frames = [];
    let previous = performance.now();
    const start = previous;
    let active = true;
    function tick() {
      const now = performance.now();
      frames.push(now - previous);
      previous = now;
      if (active) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
    const json = JSON.stringify(args);
    const encodedAt = performance.now();
    const payload = encoder.encode(json);
    const sentAt = performance.now();
    try { bytes = await invoke("xlsx_write_workbook", payload); }
    finally { active = false; }
    return { frames, stringify: [encodedAt - start], encode: [sentAt - encodedAt] };
  });
  const data = Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
  if (xlsxOnly) {
    await ipc("legacyRead", async () => check((await invoke("xlsx_to_markdown", {data: Array.from(data)})).includes("Sample"), "legacy read"));
  }
  await ipc("read", async () => {
    const text = await invoke("xlsx_to_markdown", data);
    // xlsx.rs deliberately caps the Markdown preview at 5,000 rows.
    check(text.includes(smoke ? "999" : "49999"), "xlsx content");
    if (!smoke) check(text.includes("5000 more row(s) not shown"), "xlsx truncation");
  });
  await wait(100);
}

run().catch(e => { report.error = String(e); }).finally(() =>
  invoke("finish", { report: JSON.stringify(report) }));
