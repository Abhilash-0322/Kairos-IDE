// M20-C1: same transaction (KAI-042, outline 1.9). M20 section 5 commits a state change and its
// attention in one SQLite transaction. One attention.set raise (approval, while the agent waits
// for input) performs all six section 5 steps: upsert the observation, update sessions.state,
// append the status event, resolve the waiting_input record, insert the waiting_approval record,
// and insert the command receipt. The test aborts it 100 times at each step, after that step's
// write, through the real storage writer, and checks after every abort that nothing changed:
// 0 states without their record, 0 records without their state, 0 broken foreign keys.
//
// An abort here is an exception before COMMIT, so the writer rolls back. A SIGKILL at the same
// point leaves the same uncommitted WAL frames, which SQLite discards at the next open; that
// variant needs a child process per crash and runs through `pnpm run heavy`, not in this suite.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

const ATTENTION_MODULE = new URL("./fixtures/attention-handlers.mjs", import.meta.url).href;
const STEPS = ["observation", "state", "status_event", "resolve", "raise", "receipt"];
const CRASHES_PER_STEP = 100;

let store;
before(async () => {
  store = await openIdentityStore({ modules: [ATTENTION_MODULE] });
});
after(async () => store?.close());

/** Every live session in a raising state has its one open record, and every open state record has its state. */
async function invariantFailures() {
  const missing = await store.all(
    `SELECT s.id, s.state FROM sessions s
     WHERE s.state IN ('waiting_input','waiting_approval','blocked') AND s.ended IS NULL AND s.exit_json IS NULL
       AND (SELECT count(*) FROM attention a WHERE a.agent_id = s.agent_id AND a.kind = s.state AND a.resolved_at IS NULL) <> 1`,
  );
  const orphaned = await store.all(
    `SELECT a.id, a.kind FROM attention a JOIN sessions s ON s.id = a.session_id
     WHERE a.resolved_at IS NULL AND a.kind IN ('waiting_input','waiting_approval','blocked') AND s.state <> a.kind`,
  );
  const foreignKeys = await store.query("test.foreign_key_check");
  return { missing, orphaned, foreignKeys };
}

test(`M20-C1: ${CRASHES_PER_STEP} injected aborts at each of the 6 section 5 steps leave no state without its record and no record without its state`, async () => {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  await trigger(store, s, { kind: "status", to: "waiting_input", source: "hook" });
  const args = { session_id: s.session_id, runtime_epoch: s.runtime_epoch, reason: "approval", summary: "approve deleting build/?" };
  const before = await store.snapshot();
  assert.deepEqual(await invariantFailures(), { missing: [], orphaned: [], foreignKeys: [] });

  const results = {};
  for (const step of STEPS) {
    let aborted = 0;
    for (let i = 0; i < CRASHES_PER_STEP; i += 1) {
      await assert.rejects(store.run("test.fault", { step, name: "attention.raise", args }), (error) =>
        step === "receipt" ? /BigInt/i.test(error.message) : error.message.includes(`crash after ${step}`),
      );
      // Full-table equality every time: no partial write of any step survives.
      assert.deepEqual(await store.snapshot(), before, `${step} abort ${i}`);
      aborted += 1;
    }
    const failures = await invariantFailures();
    assert.deepEqual(failures, { missing: [], orphaned: [], foreignKeys: [] }, step);
    results[step] = aborted;
  }
  console.log(`# M20-C1 aborts: ${STEPS.map((k) => `${k}=${results[k]}`).join(" ")} unchanged=600/600`);

  // Uninjected, the same raise commits all six steps together.
  const done = await store.run("attention.raise", args);
  assert.equal(done.outcome, "raised");
  const rows = await store.all("SELECT kind, resolution FROM attention WHERE agent_id = ? ORDER BY raised_at, rowid", s.agent_id);
  assert.deepEqual(rows, [
    { kind: "waiting_input", resolution: "cleared" },
    { kind: "waiting_approval", resolution: null },
  ]);
  assert.equal((await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0].state, "waiting_approval");
  assert.equal((await store.all("SELECT count(*) AS n FROM observations WHERE agent_id = ?", s.agent_id))[0].n, 1);
  assert.equal((await store.all("SELECT count(*) AS n FROM command_receipts WHERE command_type = 'attention.raise'"))[0].n, 1);
  assert.deepEqual(await invariantFailures(), { missing: [], orphaned: [], foreignKeys: [] });
});
