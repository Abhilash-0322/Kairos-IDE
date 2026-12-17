// M8-C4: provider identity is not process identity (KAI-034, outline 1.3). 20 of 20 resumes
// keep agent_id, task_id, and provider_session_id and mint a new runtime_id at epoch + 1; a
// simulated PID reuse changes 0 records.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { code, openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

let store;
before(async () => {
  store = await openIdentityStore();
});
after(() => store?.close());

const PID = 4242;

test("M8-C4: 20 of 20 resumes keep the identities and mint a new runtime_id at epoch + 1; PID reuse changes 0 records", async () => {
  const { task } = await seed(store);
  const launched = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await store.apply("agent.bind_provider_identity", { agent_id: launched.agent_id, provider_session_id: "codex-thread-0001" });
  let current = { session_id: launched.session_id, runtime_epoch: 1 };
  await toRunning(store, current, PID);
  const runtimeIds = new Set([launched.runtime_id]);
  let kept = 0;
  for (let i = 0; i < 20; i += 1) {
    // The process exits on its own: sleeping, never completed (P-4).
    assert.equal((await trigger(store, current, { kind: "exit", reason: "exited" }, { pid: PID, exit: { code: 0 } })).state, "sleeping");
    const resumed = await store.run("session.resume", { session_id: current.session_id, resume: "supported" });
    const agent = await store.query("agent.get", { agent_id: launched.agent_id });
    const ok =
      resumed.session_id === launched.session_id &&
      resumed.agent_id === launched.agent_id &&
      resumed.task_id === task.task_id &&
      resumed.provider_session_id === "codex-thread-0001" &&
      agent.provider_session_id === "codex-thread-0001" &&
      agent.task_id === task.task_id &&
      resumed.runtime_epoch === current.runtime_epoch + 1 &&
      !runtimeIds.has(resumed.runtime_id);
    assert.ok(ok, JSON.stringify({ i, resumed, agent }));
    kept += 1;
    runtimeIds.add(resumed.runtime_id);
    current = { session_id: resumed.session_id, runtime_epoch: resumed.runtime_epoch };
    // Every generation runs under the same PID: the OS reused it.
    await trigger(store, current, { kind: "host_running" }, { pid: PID });
  }
  assert.equal(current.runtime_epoch, 21);
  // runtime_id and (session_id, runtime_epoch) are one-to-one, and each generation's start is journaled.
  const started = await store.all("SELECT json_extract(payload_json, '$.runtime_id') AS r, json_extract(payload_json, '$.runtime_epoch') AS e FROM events WHERE type = 'runtime.started' AND aggregate_id = ?", launched.session_id);
  assert.equal(started.length, 21);
  assert.equal(new Set(started.map((s) => s.r)).size, 21);
  assert.deepEqual(started.map((s) => s.e), Array.from({ length: 21 }, (_, i) => i + 1));
  assert.equal((await store.all("SELECT count(*) AS n FROM events WHERE type = 'runtime.ended' AND aggregate_id = ?", launched.session_id))[0].n, 20);

  // PID reuse: signals carrying the same PID for earlier generations reach the store. Each names
  // its own (session_id, runtime_epoch), so none touches the live generation.
  const before = await store.snapshot();
  let stale = 0;
  for (let epoch = 1; epoch <= 20; epoch += 1) {
    for (const t of [{ kind: "exit", reason: "killed" }, { kind: "host_lost" }, { kind: "completion_accepted" }, { kind: "terminate_requested" }]) {
      const out = await store.apply("session.apply_trigger", { session_id: launched.session_id, runtime_epoch: epoch, trigger: t, pid: PID });
      assert.deepEqual([out.applied, out.stale, out.runtime_epoch], [false, true, 21]);
      stale += 1;
    }
  }
  const afterSnap = await store.snapshot();
  const changed = Object.keys(before).filter((t) => JSON.stringify(before[t]) !== JSON.stringify(afterSnap[t]));
  console.log(`# M8-C4 resumes: kept_identity=${kept}/20 distinct_runtime_ids=${runtimeIds.size} final_epoch=${current.runtime_epoch}; pid_reuse signals=${stale} records_changed=${changed.length}`);
  assert.equal(kept, 20);
  assert.deepEqual(changed, []);
  const view = await store.query("agent.get", { agent_id: launched.agent_id });
  assert.deepEqual(view.runtime, { session_id: launched.session_id, runtime_epoch: 21, runtime_id: [...runtimeIds].at(-1) });
});

test("section 6.3: resume is refused without a supported manifest, without a bound conversation, or while live", async () => {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await toRunning(store, s);
  await assert.rejects(store.run("session.resume", { session_id: s.session_id, resume: "supported" }), code("E_RESUME_NOT_AVAILABLE")); // no conversation
  await store.apply("agent.bind_provider_identity", { agent_id: s.agent_id, provider_session_id: "codex-thread-0002" });
  await assert.rejects(store.run("session.resume", { session_id: s.session_id, resume: "supported" }), code("E_RESUME_NOT_AVAILABLE")); // live
  await trigger(store, s, { kind: "exit", reason: "exited" });
  for (const resume of ["unsupported", "unknown", undefined]) {
    await assert.rejects(store.run("session.resume", { session_id: s.session_id, resume }), code("E_RESUME_NOT_AVAILABLE"));
  }
  assert.equal((await store.run("session.resume", { session_id: s.session_id, resume: "supported" })).runtime_epoch, 2);
});

test("section 3.4: provider_session_id is set once; another conversation is refused as identity", async () => {
  const { task } = await seed(store);
  const a = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  const b = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  assert.deepEqual(await store.apply("agent.bind_provider_identity", { agent_id: a.agent_id, provider_session_id: "thread-a" }), {
    agent_id: a.agent_id,
    provider_session_id: "thread-a",
    bound: true,
    conflict: null,
  });
  const before = await store.snapshot();
  assert.equal((await store.apply("agent.bind_provider_identity", { agent_id: a.agent_id, provider_session_id: "thread-other" })).conflict, "agent_has_other");
  assert.equal((await store.apply("agent.bind_provider_identity", { agent_id: b.agent_id, provider_session_id: "thread-a" })).conflict, "held_by_other_agent");
  assert.equal((await store.apply("agent.bind_provider_identity", { agent_id: a.agent_id, provider_session_id: "thread-a" })).bound, true);
  assert.deepEqual(await store.snapshot(), before);
  // The database refuses a second value too, whatever the caller.
  await assert.rejects(store.sql("UPDATE agents SET provider_session_id = 'thread-x' WHERE id = ?", a.agent_id), /agent identity is immutable/);
});
