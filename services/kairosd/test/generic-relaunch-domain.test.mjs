// Real storage coverage for explicit generic relaunch, never conversation resume.
import assert from "node:assert/strict";
import { test } from "node:test";
import { code, openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

const opts = { timeout: 60_000 };
async function fixture(t, provider = "generic") {
  const store = await openIdentityStore(); t.after(() => store.close());
  const { task } = await seed(store);
  const session = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider });
  return { store, task, session };
}
async function refusesWithoutEffects(store, args) {
  const before = await store.snapshot();
  await assert.rejects(store.run("session.resume", args), code("E_RESUME_NOT_AVAILABLE"));
  assert.deepEqual(await store.snapshot(), before, "refusal cannot write a receipt, event, identity or generation");
}

test("ended generic host-loss explicitly relaunches with the same identities, null conversation and a new generation", opts, async (t) => {
  const { store, task, session } = await fixture(t);
  await toRunning(store, session);
  const lost = await trigger(store, session, { kind: "host_lost" }); assert.equal(lost.state, "sleeping");
  const [before] = await store.all("SELECT id,agent_id,task_id,workspace_id,runtime_id,epoch,ended FROM sessions WHERE id = ?", session.session_id);
  assert.equal(before.ended, "runtime_lost");
  const [fault] = await store.all("SELECT id,runtime_id,resolution,resolved_at FROM attention WHERE agent_id = ? AND kind = 'runtime_fault' AND reason = 'runtime_lost'", session.agent_id);
  assert.ok(fault); assert.equal(fault.runtime_id, session.runtime_id); assert.equal(fault.resolved_at, null);
  const relaunched = await store.run("session.resume", { session_id: session.session_id, resume: "relaunch" });
  assert.deepEqual({ session_id: relaunched.session_id, agent_id: relaunched.agent_id, task_id: relaunched.task_id,
    runtime_epoch: relaunched.runtime_epoch, provider_session_id: relaunched.provider_session_id }, {
    session_id: session.session_id, agent_id: session.agent_id, task_id: task.task_id, runtime_epoch: 2, provider_session_id: null,
  });
  assert.notEqual(relaunched.runtime_id, session.runtime_id);
  const [after] = await store.all("SELECT id,agent_id,task_id,workspace_id,runtime_id,epoch,state,ended FROM sessions WHERE id = ?", session.session_id);
  for (const field of ["id", "agent_id", "task_id", "workspace_id"]) assert.equal(after[field], before[field]);
  assert.equal(after.runtime_id, relaunched.runtime_id); assert.equal(after.epoch, 2); assert.equal(after.state, "starting"); assert.equal(after.ended, null);
  const agent = await store.query("agent.get", { agent_id: session.agent_id });
  assert.equal(agent.provider, "generic"); assert.equal(agent.provider_session_id, null);
  assert.deepEqual(agent.runtime, { session_id: session.session_id, runtime_epoch: 2, runtime_id: relaunched.runtime_id });
  const events = await store.all("SELECT type,payload_json FROM events WHERE aggregate_id = ? ORDER BY seq", session.session_id);
  const starts = events.filter((event) => event.type === "runtime.started").map((event) => JSON.parse(event.payload_json));
  assert.deepEqual(starts.map((event) => event.runtime_epoch), [1, 2]);
  assert.equal(starts[1].runtime_id, relaunched.runtime_id); assert.equal(starts[1].resumed_from_epoch, 1); assert.equal(starts[1].pid, null);
  const ended = events.filter((event) => event.type === "runtime.ended").map((event) => JSON.parse(event.payload_json));
  assert.equal(ended.length, 1); assert.equal(ended[0].runtime_id, session.runtime_id); assert.equal(ended[0].ended, "runtime_lost");
  const changed = events.filter((event) => event.type === "session.state_changed").map((event) => JSON.parse(event.payload_json)).at(-1);
  assert.deepEqual(changed, { session_id: session.session_id, agent_id: session.agent_id, task_id: task.task_id,
    runtime_id: relaunched.runtime_id, runtime_epoch: 2, from: "sleeping", to: "starting", terminating: false, row: 16 });
  const [superseded] = await store.all("SELECT runtime_id,resolution,resolved_at FROM attention WHERE id = ?", fault.id);
  assert.equal(superseded.runtime_id, session.runtime_id); assert.equal(superseded.resolution, "superseded"); assert.ok(superseded.resolved_at);
});

test("generic relaunch still refuses a live process and unsupported or unrequested resume without storage changes", opts, async (t) => {
  const { store, session } = await fixture(t);
  await toRunning(store, session);
  await refusesWithoutEffects(store, { session_id: session.session_id, resume: "relaunch" });
  await trigger(store, session, { kind: "host_lost" });
  for (const resume of ["unsupported", "unknown", undefined, "supported"]) {
    await refusesWithoutEffects(store, { session_id: session.session_id, resume });
  }
});

test("persisted non-generic providers cannot forge generic relaunch and bound Codex supported resume remains available", opts, async (t) => {
  for (const provider of ["codex", "claude"]) {
    const { store, session } = await fixture(t, provider);
    await toRunning(store, session); await trigger(store, session, { kind: "host_lost" });
    const forged = { session_id: session.session_id, resume: "relaunch", provider: "generic", provider_session_id: null };
    await refusesWithoutEffects(store, forged);
    await store.apply("agent.bind_provider_identity", { agent_id: session.agent_id, provider_session_id: `${provider}-bound-conversation` });
    await refusesWithoutEffects(store, forged);
    if (provider === "codex") {
      const resumed = await store.run("session.resume", { session_id: session.session_id, resume: "supported" });
      assert.equal(resumed.session_id, session.session_id); assert.equal(resumed.agent_id, session.agent_id);
      assert.equal(resumed.runtime_epoch, 2); assert.notEqual(resumed.runtime_id, session.runtime_id);
      assert.equal(resumed.provider_session_id, "codex-bound-conversation");
      assert.equal((await store.query("agent.get", { agent_id: session.agent_id })).provider, "codex");
    }
  }
});
