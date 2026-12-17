// KAI-193 L3 measurement (criterion 2), not a test: scans a COPY of the real task, project and
// user folders. Usage: node test/sync-files-bench.mjs <copied support dir>. Never point it at live data.
import { readdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SYNC_FILES_HANDLER_MODULE } from "../dist/sync/files/store.js";
import { SyncFilesService } from "../dist/sync/files/service.js";
import { openIdentityStore } from "./identity-helpers.mjs";

const support = process.argv[2];
if (!support || support.includes("Application Support")) throw new Error("pass a copied support dir, never the live one");
const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE], supportDir: support });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const projects = readdirSync(join(support, "projects")).filter((n) => UUID.test(n));
for (const id of projects) await store.sql("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, 0)", id, id.slice(0, 8));
const owner = projects[0];
let n = 0;
for (const key of readdirSync(join(support, "tasks"))) {
  n += 1;
  await store.sql("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, 0, 0)",
    `0193a6f0-0000-7000-8000-${String(n).padStart(12, "0")}`, owner, key, key, String(n).padStart(6, "0"));
}
let c = 0;
const engine = { hostId: () => "bench-host", now: () => `${Date.now()}-${String(++c).padStart(6, "0")}-bench-host`, onApplied: () => () => {}, onTaskKeyChanged: () => () => {} };
// Writer stalls: the longest single storage.apply the scan issues.
let maxApply = 0;
let applies = 0;
const storage = {
  query: (name, p) => store.storage.query(name, p),
  apply: async (name, args) => {
    const t = performance.now();
    try {
      return await store.storage.apply(name, args);
    } finally {
      maxApply = Math.max(maxApply, performance.now() - t);
      applies += 1;
    }
  },
};
// Event-loop stalls while scanning (how long other kairosd work could wait).
let maxLag = 0;
let last = performance.now();
const lag = setInterval(() => {
  const now = performance.now();
  maxLag = Math.max(maxLag, now - last - 10);
  last = now;
}, 10);
const service = new SyncFilesService({ support, storage, engine, links: null, enabled: () => true, keepAllEvidence: () => false, manual: true });
service.start();
const out = [];
const run = async (label) => {
  maxApply = 0; applies = 0; maxLag = 0; last = performance.now();
  const r = await service.scan();
  out.push({ label, files: r.files, hashed: r.hashed, mb_hashed: +(r.bytesHashed / 1e6).toFixed(1), recorded: r.recorded, ms: Math.round(r.durationMs), applies, max_apply_ms: Math.round(maxApply), max_event_loop_lag_ms: Math.round(maxLag) });
};
await run("first scan (every file hashed and recorded)");
await run("second scan (nothing changed: stat only)");
// A burst of 50 agent edits through the watcher path.
const keys = readdirSync(join(support, "tasks")).slice(0, 50);
const t0 = performance.now();
for (const key of keys) {
  appendFileSync(join(support, "tasks", key, "agent-log.md"), `\n- bench line ${Date.now()}\n`);
  service.hint(`tasks/${key}/agent-log.md`);
}
await new Promise((r) => setTimeout(r, 800));
await service.idle();
out.push({ label: "watcher burst: 50 appended agent-log.md files, hinted then coalesced", ms_from_first_edit: Math.round(performance.now() - t0) });
await run("scan after the burst");
clearInterval(lag);
console.log(JSON.stringify(out, null, 2));
await service.close();
await store.close({ keep: true });
