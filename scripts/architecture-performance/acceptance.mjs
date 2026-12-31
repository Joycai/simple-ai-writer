// Read-only reproduction of the stage 4 tables. Per-round warmups are excluded.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const raw = gunzipSync(readFileSync(new URL("stage4.json.gz", import.meta.url)));
const { desktop, audit } = JSON.parse(raw);
const sorted = xs => xs.toSorted((a, b) => a - b);
const median = xs => {
  const values = sorted(xs);
  return (values[Math.floor((xs.length - 1) / 2)] + values[Math.floor(xs.length / 2)]) / 2;
};
const p95 = xs => sorted(xs)[Math.ceil(xs.length * 0.95) - 1];
const display = xs => xs.map(x => x.toFixed(1)).join(" / ");

for (const probe of desktop) {
  const { samples, commit, ioWait, throttle } = probe;
  console.log(commit, throttle ? "throttle" : ioWait ? "wait" : "standard");
  for (const name of new Set(samples.map(s => s.name))) {
    const runs = samples.filter(s => s.name === name);
    if (runs.length !== 3) throw new Error("Incomplete desktop samples");
    console.log(name, "long events", runs.flatMap(r => r.events).length);
    for (const key of Object.keys(runs[0].metrics)) {
      const values = runs.map(r => r.metrics[key]);
      console.log(key, "p95", display(values.map(p95)), "max", display([Math.max(...values.flat())]));
    }
  }
}

function compare(batches, delay) {
  const changes = [], before = [], after = [];
  for (const batch of batches) {
    const runs = batch.runs.filter(r => r.round && r.delay === delay);
    const changesInBatch = [];
    for (const old of runs.filter(r => !r.queued)) {
      const current = runs.find(r => r.round === old.round && r.queued);
      const time = p95(old.latency), next = p95(current.latency);
      changesInBatch.push(100 * (next / time - 1));
      before.push(old);
      after.push(current);
      console.log("pair", old.round, "µs", time, next, "backlog", current.backlog,
        "drained/s", current.drainedRps, "peak beat µs", old.maxBeat, current.maxBeat);
    }
    if (changesInBatch.length !== (delay ? 3 : 6)) throw new Error("Incomplete audit samples");
    console.log(batch.env.commit, "delay ms", delay, "%", display(changesInBatch),
      "median", median(changesInBatch).toFixed(1));
    changes.push(...changesInBatch);
  }
  console.log("pooled p95 µs", p95(before.flatMap(r => r.latency)), p95(after.flatMap(r => r.latency)),
    "paired median %", median(changes).toFixed(1), "over 10%", changes.filter(c => c > 10).length, "/", changes.length);
}
compare(audit, 0);
compare(audit, 5);
