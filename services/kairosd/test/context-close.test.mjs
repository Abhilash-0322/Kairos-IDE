// KAI-088: kairosd's context runtime quiesces on shutdown. Every KSP hello starts a background
// reconnect (identity read, then rescan) that reads storage and traces; stop() awaits
// ContextRuntime.close() before storage closes, so none of it runs after the daemon has stopped.
// Deterministic: the reconnect's identity read is held on a gate the test controls.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CONTEXT_HANDLER_MODULE } from "@kairos/context";
import { openStorage } from "@kairos/storage";
import { createContext } from "../dist/context/index.js";
import { tempSupport } from "./helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";

const turns = async (n) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("close() resolves only after a running reconnect finishes, and later reconnects do nothing", async (t) => {
  const support = tempSupport(t);
  const migrations = migrationsWithPending();
  t.after(() => migrations.cleanup());
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [CONTEXT_HANDLER_MODULE],
    migrationsDir: migrations.dir,
  });
  t.after(() => storage.close());

  let gate = null;
  let reads = 0;
  const identity = {
    async projectsAfter() {
      reads += 1;
      if (gate !== null) await gate.promise;
      return [];
    },
    tasksAfter: async () => [],
    task: async () => null,
    agent: async () => null,
    trace: async () => ({}),
  };
  const traces = [];
  const context = createContext({ support, storage, identity, trace: (event) => traces.push(event) });
  await context.start();
  assert.ok(!traces.includes("attention.context_startup_failed"), traces.join());

  let release;
  gate = { promise: new Promise((resolve) => (release = resolve)) };
  const reconnect = context.reconnect();
  await turns(5);
  assert.equal(reads, 2, "the reconnect is waiting in its identity read");

  let closed = false;
  const closing = context.close().then(() => (closed = true));
  await turns(20);
  assert.equal(closed, false, "close() waits for the running reconnect");

  release();
  await closing;
  await reconnect;
  assert.equal(closed, true);
  assert.ok(!traces.includes("attention.context_reconnect_failed"), traces.join());

  // After close, a hello's reconnect starts no work: no identity read, no trace.
  const before = traces.length;
  await context.reconnect();
  await turns(5);
  assert.equal(reads, 2);
  assert.equal(traces.length, before);
});
