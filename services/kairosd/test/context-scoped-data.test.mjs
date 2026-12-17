// Outline 2.2 in kairosd: the scoped_data fact index (migration 0014, M6 section 2) on a throwaway
// daemon. data.place leaves an explicit_place row with its placer; context.read serves facts from
// the index only when the index was derived from the bytes on disk, so an edit made behind the
// daemon's back (no watcher here) still reads exactly as Phase 1 did. Temp support directories only.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CONTEXT_HANDLER_MODULE, SCOPED_DATA_QUERY } from "@kairos/context";
import { ksp } from "@kairos/ksp";
import { openStorage, uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";

const opts = { timeout: 120_000 };
const FACT_LINE = /^- .+/;
const diskFacts = (text) => text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)).filter((l) => FACT_LINE.test(l));

async function boot(t) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 1 });
  const traces = [];
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: (line) => traces.push(JSON.parse(line)) });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close(); break; }
    catch (error) { if (Date.now() > deadline) throw error; }
  }
  const cli = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await cli.hello({ token, role: "cli", capabilities: [] })).ok, true);
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; cli.close(); daemon.stop(); await daemon.stopped; };
  t.after(stop);
  return { support, seed, traces, cli, stop };
}

async function indexedFacts(support) {
  const storage = await openStorage({ supportDir: support, lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() }, appVersion: "test", handlerModules: [CONTEXT_HANDLER_MODULE] });
  try { return await storage.query(SCOPED_DATA_QUERY, {}); } finally { await storage.close(); }
}

test("data.place records explicit_place provenance; context.read stays byte-for-byte Phase 1 across a hidden edit", opts, async (t) => {
  const { support, seed, traces, cli, stop } = await boot(t);
  const task = seed.tasks[0];
  const path = `tasks/${task.key}/data.md`;
  const abs = join(support, ...path.split("/"));
  const placed = await cli.request("data.place", { command_id: uuidv7(), scope: "task", target_id: task.key, text: "Uses the scoped_data index." });
  assert.equal(placed.ok, true, JSON.stringify(placed.error ?? null)); assert.equal(placed.body.outcome, "placed");
  assert.ok(traces.some((e) => e.event === "context.placement_attributed" && e.attributed === 1), "the placed line was attributed");

  const read = async () => { const r = await cli.request("context.read", { scope: "task", target_id: task.key, kind: "facts" }); assert.equal(r.ok, true, JSON.stringify(r.error ?? null)); return r.body; };
  let body = await read();
  assert.deepEqual(body.lines, diskFacts(readFileSync(abs, "utf8")));
  assert.deepEqual(body.lines, ["- Uses the scoped_data index."]);

  // A person edits the file while the daemon runs and no watcher hint arrives.
  writeFileSync(abs, `${readFileSync(abs, "utf8")}Authored note.\n- Added by hand.\r\n`);
  body = await read();
  assert.deepEqual(body.lines, diskFacts(readFileSync(abs, "utf8")), "disk wins: the read rescans a stale index first");
  assert.deepEqual(body.lines, ["- Uses the scoped_data index.", "- Added by hand."]);
  assert.equal(traces.some((e) => e.event === "context.read_index_stale" || e.event === "attention.scoped_data_read_failed"), false);
  await stop();

  const rows = (await indexedFacts(support)).filter((r) => r.path === path);
  assert.deepEqual(rows.map((r) => [r.ordinal, r.fact, r.source, r.scope, r.targetId]), [
    [1, "Uses the scoped_data index.", "explicit_place", "task", task.key],
    [2, "Added by hand.", "authored", "task", task.key],
  ]);
  assert.equal(typeof rows[0].placerId, "string"); assert.equal(typeof rows[0].placedAt, "number");
  assert.equal(rows[1].placerId, null); assert.equal(rows[1].placedAt, null);
  assert.ok(rows.every((r) => r.taskId === task.task_id && r.projectId === null), "facts link to their task by ID");
});
