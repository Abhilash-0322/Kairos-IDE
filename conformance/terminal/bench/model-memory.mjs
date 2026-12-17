// KAI-007 SC12 / M3-C10, C13: snapshot bytes and model memory at 1, 10, and 30
// sessions, at 200 by 2,000. A timing-sensitive measurement: run it only
// through the quiet-state preflight (conformance/terminal/README.md).
// Usage: node --expose-gc conformance/terminal/bench/model-memory.mjs [--workload colored-log] [--out file.json]
import { writeFileSync } from "node:fs";
import { createHeadlessAdapter, openModel } from "../harness.mjs";
import { COLS, ROWS, WORKLOADS } from "./workloads.mjs";

const args = process.argv.slice(2);
const value = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const workload = value("--workload", "colored-log");
const out = value("--out", null);
const counts = (value("--sessions", "1,10,30")).split(",").map(Number);
const gc = globalThis.gc ?? (() => {});

function memory() {
  gc();
  gc();
  const m = process.memoryUsage();
  return { rss: m.rss, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers };
}

const events = WORKLOADS[workload]();
const results = [];
for (const count of counts) {
  const before = memory();
  const adapter = createHeadlessAdapter({ contentSerializer: "extended" });
  const models = [];
  for (let i = 0; i < count; i++) {
    const model = openModel(adapter, COLS, ROWS);
    for (const e of events) await model.apply(e);
    models.push(model);
  }
  const after = memory();
  const snapshot = await models[0].snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  results.push({
    sessions: count,
    rss_bytes: after.rss,
    rss_marginal_per_session: Math.round((after.rss - before.rss) / count),
    heap_marginal_per_session: Math.round((after.heapUsed - before.heapUsed) / count),
    snapshot_bytes: snapshot.ok ? snapshot.meta.bytes : null,
    scrollback_dropped_rows: snapshot.ok ? snapshot.meta.scrollback_dropped_rows : null,
  });
  for (const model of models) model.close();
  console.log(JSON.stringify(results.at(-1)));
}
const report = { criterion: "KAI-007 SC12 / M3-C10", workload, cols: COLS, rows: ROWS, node: process.version, results, measured_at: new Date().toISOString() };
if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
