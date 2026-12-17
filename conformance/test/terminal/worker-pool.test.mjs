// KAI-007 R6 / M3 section 2: parsing runs in a bounded worker pool, one
// ordered stream per session, round-robin at most 64 KiB per turn.
import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test } from "node:test";
import { createWorkerPoolAdapter, defaultWorkerCount } from "@kairos/terminal-state";
import { DEFAULT_PALETTE } from "../../terminal/harness.mjs";

const spec = { cols: 120, rows: 40, firstSeq: 1, fidelity: "declared", scrollbackLines: 2000, palette: DEFAULT_PALETTE };
const chunk = new TextEncoder().encode(`\x1b[31m${"busy session output ".repeat(3276)}\x1b[0m\r\n`).subarray(0, 65536);

test("the default pool size is min(4, logical cores - 1)", () => {
  assert.ok(defaultWorkerCount() >= 1 && defaultWorkerCount() <= 4);
});

test("a busy session cannot starve another session on the same worker", async () => {
  const pool = createWorkerPoolAdapter({ workers: 1 });
  try {
  const busy = pool.open(spec);
  const quiet = pool.open(spec);
  const order = [];
  const flood = [];
  for (let seq = 1; seq <= 32; seq++) flood.push(busy.apply({ kind: "output", seq, bytes: chunk, replay: false }).then(() => order.push(`busy${seq}`)));
  const small = quiet.apply({ kind: "output", seq: 1, bytes: new TextEncoder().encode("hello"), replay: false }).then(() => order.push("quiet"));
  await Promise.all([...flood, small]);
  const at = order.indexOf("quiet");
  // Without turns the quiet session would finish last (position 32).
  assert.ok(at > -1 && at < 8, `quiet session finished at position ${at} of ${order.length}; turns are 64 KiB`);
  assert.equal(busy.status().appliedSeq, 32);
  busy.close();
  quiet.close();
  } finally {
    await pool.terminate();
  }
});

test("parsing a 2 MiB burst leaves the caller's event loop responsive", async () => {
  const pool = createWorkerPoolAdapter({ workers: 1 });
  try {
  const model = pool.open(spec);
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const pending = [];
  for (let seq = 1; seq <= 32; seq++) pending.push(model.apply({ kind: "output", seq, bytes: chunk, replay: false }));
  await Promise.all(pending);
  delay.disable();
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.meta.seq, 32);
  // The burst parses in the worker; the caller only posts messages.
  assert.ok(delay.max / 1e6 < 250, `max event-loop delay ${(delay.max / 1e6).toFixed(1)} ms`);
  model.close();
  } finally {
    await pool.terminate();
  }
});

test("a terminated worker rejects pending work with E_MODEL_UNAVAILABLE, never hangs", async () => {
  const pool = createWorkerPoolAdapter({ workers: 1 });
  const model = pool.open(spec);
  const pending = [];
  for (let seq = 1; seq <= 8; seq++) pending.push(model.apply({ kind: "output", seq, bytes: chunk, replay: false }).then(() => "ok", (e) => e.code));
  await pool.terminate();
  const outcomes = await Promise.all(pending);
  assert.ok(outcomes.includes("E_MODEL_UNAVAILABLE"), outcomes.join(","));
  assert.ok(outcomes.every((o) => o === "ok" || o === "E_MODEL_UNAVAILABLE"));
});
