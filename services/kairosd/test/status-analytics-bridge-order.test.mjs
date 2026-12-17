// PURE controlled-promise bridge regressions. No daemon, native process, SQLite, clock or timer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StatusAnalyticsBridge } from "../dist/ksp/status-analytics-bridge.js";

const REF = Object.freeze({ agent_id: "0193a3c4-0000-7000-8000-000000000001", task_id: "0193a3c4-0000-7000-8000-000000000002",
  provider: "codex", session_id: "0193a3c4-0000-7000-8000-000000000003", runtime_epoch: 1, runtime_id: "0193a3c4-0000-7000-8000-000000000004" });
const OTHER = Object.freeze({ ...REF, agent_id: "0193a3c4-0000-7000-8000-000000000005",
  session_id: "0193a3c4-0000-7000-8000-000000000006", runtime_id: "0193a3c4-0000-7000-8000-000000000007" });
function frame(state, sequence, ref = REF) {
  return Object.freeze({ ref, session_revision: sequence, observation_cursor: `observation-${sequence}`, input_stamp: `stamp-${sequence}`,
    resolved_at: 100 - sequence, // Deliberately the reverse of actual delivery order.
    delivery: Object.freeze({ source_instance: "direct-source", sequence }), shown_arm: "control", next_boundary_at: null,
    arms: Object.freeze({ control: Object.freeze({ state, activity: "known", source: "hook", channel: "fixture:hook",
      since: "2026-11-20T00:00:00.000Z", confirmed_at: "2026-11-20T00:00:00.000Z", stale: false,
      provider_state: null, corroboration: "not_required", ended: null, exit_code: null, completion: null, wait_reason: state === "waiting_input" ? "turn_end" : null }) }) });
}
function fixture(captureGeneration) {
  const offered = [];
  const dropped = [];
  const bridge = new StatusAnalyticsBridge({ source: { captureResolved: async () => null, captureGeneration },
    providerVersion: async () => null, recordResolved: (value) => offered.push(value), dropped: (reason) => dropped.push(reason),
    pendingCapacity: 10_000, sourceInstance: "bridge-source", now: () => 0 });
  return { bridge, offered, dropped };
}

test("in-flight hint returning current C cannot precede already captured direct B,C from the same generation", async () => {
  const started = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const { bridge, offered, dropped } = fixture(() => { started.resolve(); return captured.promise; });
  bridge.afterCommit({ ref: REF, reason: "committed" });
  await started.promise;
  const b = frame("blocked", 2);
  const c = frame("waiting_input", 3);
  bridge.resolved(b);
  bridge.resolved(c);
  captured.resolve(c); // The hint read already includes C, not a historical pre-B value.
  await bridge.idle();
  assert.deepEqual(offered.map((value) => value.arms.control.state), ["blocked", "waiting_input"]);
  assert.deepEqual(offered.map((value) => value.session_revision), [2, 3]);
  assert.deepEqual(offered.map((value) => value.delivery.sequence), [1, 2]);
  assert.deepEqual(offered.map((value) => value.observation_cursor), [b.observation_cursor, c.observation_cursor]);
  assert.deepEqual(dropped, ["superseded_hint"]);
  bridge.close();
});

test("direct B,C also supersede an earlier queued hint before its async capture starts", async () => {
  const started = Promise.withResolvers();
  const blocking = Promise.withResolvers();
  const calls = [];
  const { bridge, offered, dropped } = fixture((key) => { calls.push(key.session_id); started.resolve(); return blocking.promise; });
  bridge.afterCommit({ ref: OTHER, reason: "committed" });
  await started.promise;
  bridge.afterCommit({ ref: REF, reason: "committed" });
  bridge.resolved(frame("blocked", 2));
  bridge.resolved(frame("waiting_input", 3));
  blocking.resolve(frame("running", 1, OTHER));
  await bridge.idle();
  assert.deepEqual(calls, [OTHER.session_id], "superseded queued hint performs no later-state read");
  assert.deepEqual(offered.map((value) => [value.ref.session_id, value.arms.control.state]),
    [[OTHER.session_id, "running"], [REF.session_id, "blocked"], [REF.session_id, "waiting_input"]]);
  assert.deepEqual(dropped, ["superseded_hint"]);
  bridge.close();
});

test("an unrelated direct generation does not suppress a valid in-flight hint", async () => {
  const started = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const { bridge, offered, dropped } = fixture(() => { started.resolve(); return captured.promise; });
  bridge.afterCommit({ ref: REF, reason: "committed" });
  await started.promise;
  bridge.resolved(frame("blocked", 2, OTHER));
  captured.resolve(frame("running", 1));
  await bridge.idle();
  assert.deepEqual(offered.map((value) => [value.ref.session_id, value.arms.control.state]), [[REF.session_id, "running"], [OTHER.session_id, "blocked"]]);
  assert.deepEqual(dropped, []);
  bridge.close();
});

test("a hint capture returning a different runtime is dropped without rebinding", async () => {
  const { bridge, offered, dropped } = fixture(async () => frame("running", 1, OTHER));
  bridge.afterCommit({ ref: REF, reason: "committed" });
  await bridge.idle();
  assert.deepEqual(offered, []);
  assert.deepEqual(dropped, ["capture_failed"]);
  bridge.close();
});
