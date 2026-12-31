// Production assembly, blob frame, source/nonce check and result path. No project files.
import { invoke } from "@tauri-apps/api/core";
import { harvestDeck, HARVESTER_SOURCE } from "../../src/lib/pptx/harvest";

const fixture = `<!doctype html><meta charset="utf-8"><style>
body { margin: 0 } .slide { width: 800px; height: 450px; overflow: hidden; }
.panel { width: 150px; height: 100px; background: linear-gradient(45deg, red, blue) }
</style><body>
<section class="slide"><h1>First panel</h1><div class="panel"></div></section>
<section class="slide"><h1>Second panel</h1>
<svg width="160" height="80" xmlns="http://www.w3.org/2000/svg"><circle cx="40" cy="40" r="30" fill="blue"/></svg>
</section>
<script>parent.postMessage("unexpected-inline", "*"); document.querySelector("h1").textContent="changed";</script>
</body>`;

async function run() {
  let injected = false;
  let origin;
  let sandbox;
  window.addEventListener("message", (event) => {
    if (event.data === "unexpected-inline") injected = true;
    if (event.data?.type === "saw-pptx-harvest") {
      origin = event.origin;
      sandbox = document.querySelector("iframe")?.getAttribute("sandbox");
    }
  });
  const violations = [];
  window.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
  const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(HARVESTER_SOURCE)))));
  const checked = [];
  for (const sample of [fixture, fixture.replace('<meta charset="utf-8">', "")]) {
    const deck = await harvestDeck(sample, null).catch(error => {
      throw Error(JSON.stringify({ hash, reason: String(error), injected, origin, violations }));
    });
    const images = deck.slides.map(s => s.blocks.filter(b => b.kind === "image").length);
    const headings = ["First panel", "Second panel"];
    if (injected || origin !== "null" || sandbox !== "allow-scripts" || deck.slides.length !== 2 ||
      deck.slides.some((s, i) => !JSON.stringify(s.blocks).includes(headings[i]) || !images[i])) {
      throw new Error(JSON.stringify({ injected, origin, sandbox, images, issues: deck.slides.map(s => s.degraded) }));
    }
    checked.push({ images, canvas: deck.canvas });
  }
  return { hash, version: await invoke("version"), sandbox, origin, injected, checked };
}

run().catch(error => ({ error: String(error) }))
  .then(result => invoke("finish", { report: JSON.stringify(result) }));
