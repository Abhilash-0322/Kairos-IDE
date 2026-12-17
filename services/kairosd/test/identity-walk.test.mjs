// M8-C5, persistence half (KAI-034, outline 1.3). A seeded random walk drives sessions through
// the storage worker's handlers and checks, after every step, that the stored row reads back as
// the snapshot the pure machine predicts. The 10,000-step walk over the machine itself is
// packages/domain/test/state-machines.test.mjs. This one is 2,000 steps because each applied step
// is a durable F_FULLFSYNC commit. Half of its steps pick a trigger that
// applies in the current state, so every row reaches the database at least once.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { reachableSnapshots, runtimeTransition, snapshotOf, triggerVariants } from "@kairos/domain";
import { openIdentityStore, seed } from "./identity-helpers.mjs";

let store;
before(async () => {
  store = await openIdentityStore();
});
after(() => store?.close());

test("M8-C5: 2,000 handler steps persist exactly the machine's snapshot, with 0 undocumented states", async () => {
  let seedValue = 0x9e3779b9;
  const rand = (n) => {
    seedValue ^= seedValue << 13;
    seedValue ^= seedValue >>> 17;
    seedValue ^= seedValue << 5;
    return (seedValue >>> 0) % n;
  };
  const documented = new Set(reachableSnapshots().map((s) => JSON.stringify(s)));
  const triggers = triggerVariants().filter((t) => t.kind !== "launch_intent");
  const { task } = await seed(store);
  let n = 0;
  async function launch() {
    const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
    n += 1;
    await store.apply("agent.bind_provider_identity", { agent_id: s.agent_id, provider_session_id: `walk-thread-${n}` });
    return { session_id: s.session_id, runtime_epoch: 1, snap: { state: "created", live: false, terminating: false } };
  }
  let cur = await launch();
  let undocumented = 0;
  let mismatches = 0;
  const rows = new Set([1]);
  for (let step = 0; step < 2000; step += 1) {
    if (rand(40) === 0) {
      cur = await launch();
      continue;
    }
    const applicable = triggers.filter((c) => runtimeTransition(cur.snap, c).applied);
    const t = rand(2) === 0 && applicable.length > 0 ? applicable[rand(applicable.length)] : triggers[rand(triggers.length)];
    // KAI-159, KAI-233: the handler marks the spawn's answer (running, failed, timeout) resumed from the generation alone (identity.ts
    // transitionSession: epoch > 1, not a generic relaunch); a caller's flag is ignored.
    const effective = ["host_running", "host_failed", "spawn_timeout"].includes(t.kind) ? { kind: t.kind, ...(cur.runtime_epoch > 1 ? { resumed: true } : {}) } : t;
    const want = runtimeTransition(cur.snap, effective);
    rows.add(want.row);
    if (t.kind === "resume_accepted") {
      if (want.row === 16) {
        const r = await store.run("session.resume", { session_id: cur.session_id, resume: "supported" });
        assert.equal(r.runtime_epoch, cur.runtime_epoch + 1);
        cur.runtime_epoch = r.runtime_epoch;
      } else {
        await assert.rejects(store.run("session.resume", { session_id: cur.session_id, resume: "supported" }), (e) => e.code === "E_RESUME_NOT_AVAILABLE");
      }
    } else {
      const got = await store.apply("session.apply_trigger", { session_id: cur.session_id, runtime_epoch: cur.runtime_epoch, trigger: t });
      assert.deepEqual([got.row, got.applied], [want.row, want.applied], `${JSON.stringify(cur.snap)} × ${JSON.stringify(t)}`);
    }
    cur.snap = want.to;
    const row = await store.query("session.get", { session_id: cur.session_id });
    const stored = snapshotOf(row);
    if (JSON.stringify(stored) !== JSON.stringify(want.to)) mismatches += 1;
    if (!documented.has(JSON.stringify(stored))) undocumented += 1;
  }
  console.log(`# M8-C5 storage walk: steps=2000 sessions=${n} rows_reached=${rows.size}/18 stored_vs_machine_mismatches=${mismatches} undocumented=${undocumented}`);
  assert.equal(mismatches, 0);
  assert.equal(undocumented, 0);
  assert.equal(rows.size, 18);
});
