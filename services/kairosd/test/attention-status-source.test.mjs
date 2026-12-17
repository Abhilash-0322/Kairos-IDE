// Owned source/bridge checks, not another native launch workflow. Uses real core storage;
// the combined actual daemon/native/analytics fixture has its sole launch-lane writer.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { evaluateCompletion, makeObservation } from "@kairos/domain";
import { codexAdapter, unknownEntry } from "@kairos/providers";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { HookObservationSink } from "../dist/ksp/observations.js";
import { statusCommitResult } from "../dist/ksp/attention.js";
import { StatusAnalyticsBridge } from "../dist/ksp/status-analytics-bridge.js";

const MODULE = new URL("./fixtures/status-capture-handlers.mjs", import.meta.url).href;
const ENTRY = codexAdapter.entries.find((entry) => entry.version_range === ">=0.165.0 <0.166.0");
const THREAD = "0193a3c4-0000-7000-8000-00000000c0de";
let store;
let now = Date.now();
before(async () => { store = await openIdentityStore({ modules: [MODULE] }); });
after(async () => store?.close());

async function running(extra = {}) {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await toRunning(store, s);
  // These source fixtures launch the known entry below. Capture must obtain the matching
  // policy from its recorded generation, rather than borrowing that registration's memory.
  const policyId = uuidv7();
  await store.sql(
    "INSERT INTO operations (id,kind,phase,resource_id,recovery_payload,task_id,created_at,updated_at,finished_at) VALUES (?, 'session.spawn', 'applied', ?, ?, ?, 0, 0, 0)",
    policyId, s.session_id, JSON.stringify({ runtime_id: s.runtime_id, runtime_epoch: s.runtime_epoch,
      launch: { runtime: { provider: "codex", version: "0.165.0", hooks: "enabled" }, hook_health: { health: "pending" } } }), s.task_id,
  );
  now = Date.now();
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, now: () => now, sourceInstance: "owned-source", ...extra });
  const key = { session_id: s.session_id, runtime_epoch: s.runtime_epoch };
  sink.launch(key, ENTRY);
  return { sink, s, key, policyId, binding: { kind: "hook", ...s } };
}

const report = (r, event = "Stop") => r.sink.report(r.binding, { ...r.key, kind: "observation",
  observation: { hook_event_name: event, session_id: THREAD, turn_id: "source-test", kairos_observed_at: now } });
const guard = (capture) => store.apply("test.status_capture_matches", capture);

test("coherent passive capture equals public control; it changes no row, event, receipt or notification", async () => {
  const notices = [];
  const r = await running({ observer: { resolved: (frame) => notices.push(frame), invalidated() {} } });
  await report(r);
  const publicView = await r.sink.snapshot(r.s.agent_id);
  const count = notices.length;
  const before = await store.snapshot();
  const frame = await r.sink.captureResolved(r.s.agent_id);
  assert.deepEqual(await store.snapshot(), before);
  assert.equal(notices.length, count);
  assert.deepEqual(frame.arms.control, publicView.status);
  assert.deepEqual(Object.keys(frame.arms), ["control"]);
  assert.equal(frame.ref.task_id, r.s.task_id);
  assert.equal(frame.ref.runtime_id, r.s.runtime_id);
  assert.deepEqual({ session_id: frame.ref.session_id, runtime_epoch: frame.ref.runtime_epoch }, r.key);
  assert.equal(await guard(frame), true);
  assert.ok(Object.isFrozen(frame) && Object.isFrozen(frame.ref) && Object.isFrozen(frame.arms.control));
  assert.equal(await r.sink.captureResolved("missing-agent"), null);
});

test("cursor and input stamp detect a delayed insertion even when source time and session revision do not advance", async () => {
  const r = await running();
  await report(r);
  const old = await r.sink.captureResolved(r.s.agent_id);
  const observation = makeObservation({ ...r.key, source: "transcript", channel: "fixture:late", observed_at: now - 1000, state: "waiting_input" });
  const inserted = await store.apply("session.record_observation", { observation, transition: null });
  const next = await r.sink.captureResolved(r.s.agent_id);
  assert.equal(next.session_revision, old.session_revision);
  assert.notEqual(next.input_stamp, old.input_stamp);
  assert.equal(next.observation_cursor, inserted.observation_id);
  assert.equal(await guard(old), false);
  assert.equal(await guard(next), true);
  assert.equal(next.arms.control.source, "hook");
  assert.equal(next.arms.control.channel, "codex:hook:Stop");
});

test("strict feedback rejects a replaced generation; historical binding remains valid and no old cursor is borrowed", async () => {
  const r = await running();
  await report(r);
  const old = await r.sink.captureResolved(r.s.agent_id);
  await store.apply("agent.bind_provider_identity", { agent_id: r.s.agent_id, provider_session_id: THREAD });
  await trigger(store, r.s, { kind: "exit", reason: "exited" });
  const next = await store.run("session.resume", { session_id: r.s.session_id, resume: "supported" });
  const current = await r.sink.captureResolved(r.s.agent_id);
  assert.equal(current.ref.runtime_epoch, next.runtime_epoch);
  assert.equal(current.observation_cursor, null);
  assert.equal(await guard(old), false);
  assert.equal(await store.apply("test.status_history_matches", old.ref), true);
  assert.equal(await store.apply("test.status_history_matches", { ...old.ref, task_id: "foreign-task" }), false);
  assert.equal(await store.apply("test.status_history_matches", { ...old.ref, runtime_id: "unknown-runtime" }), false);
  assert.equal(await store.apply("test.status_history_matches", { ...old.ref, provider: "foreign-provider" }), false);
  assert.equal(await r.sink.captureGeneration(old.ref), null);
});

test("hook notifications describe committed rows and are independent of a throwing or rejecting telemetry listener", async () => {
  const seen = [];
  const drops = [];
  const r = await running({ observer: { resolved(frame) { seen.push(frame); throw new Error("telemetry only"); }, invalidated() {} }, dropped: (kind) => drops.push(kind) });
  assert.equal((await report(r)).effect, "transition");
  assert.equal(seen.length, 1);
  assert.equal(await guard(seen[0]), true);
  assert.equal(seen[0].arms.control.state, "waiting_input");
  assert.equal((await store.all("SELECT count(*) AS n FROM attention WHERE agent_id = ?", r.s.agent_id))[0].n, 1);
  assert.deepEqual(drops, ["notification_failed"]);
  const rejected = await running({ observer: { resolved: () => Promise.reject(new Error("async telemetry only")), invalidated() {} }, dropped: (kind) => drops.push(kind) });
  assert.equal((await report(rejected)).effect, "transition");
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.deepEqual(drops, ["notification_failed", "notification_failed"]);
});

test("optional internal capture failure cannot roll back the successful authoritative transition", async () => {
  const r = await running();
  const out = await store.apply("test.status_capture_failure", { ...r.key, trigger: { kind: "status", to: "blocked", source: "hook" } });
  assert.equal(out.applied, true);
  assert.equal(out.status_capture, null);
  assert.equal(out.status_capture_failed, true);
  assert.equal((await store.query("session.get", { session_id: r.s.session_id })).state, "blocked");
  assert.equal((await store.all("SELECT count(*) AS n FROM attention WHERE agent_id = ?", r.s.agent_id))[0].n, 1);
  const expected = { ...out };
  delete expected.status_capture;
  delete expected.status_capture_failed;
  assert.deepEqual(statusCommitResult(out), expected);
});

test("completion post-commit adapter retains verified provenance and strips all internal capture fields", async () => {
  const frames = [];
  const r = await running({ observer: { resolved: (frame) => frames.push(frame), invalidated() {} } });
  writeFileSync(join(store.dir, "source-result.txt"), "verified");
  const claim = { ...r.key, claimed_outcome: "verified source", validation_artifacts: [{ path: "source-result.txt" }], remaining_risks: [] };
  const out = await store.run("agent.report_completion", { ...claim, capture_status: true, evaluation: evaluateCompletion(claim, { workspace: store.dir, task: null }) });
  assert.equal(frames.length, 0, "writer decoration itself never notifies before commit");
  const visible = statusCommitResult(out, r.sink);
  assert.equal(visible.verified, true);
  assert.equal("status_capture" in visible, false);
  assert.equal("status_capture_failed" in visible, false);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].arms.control.state, "completed");
  assert.equal(frames[0].arms.control.channel, "ksp:agent.report");
  assert.equal(frames[0].arms.control.completion.verified, true);
  assert.equal(await guard(frames[0]), true);
  assert.equal(JSON.stringify(frames[0]).includes("source-result.txt"), false);
  assert.equal(JSON.stringify(frames[0]).includes("verified source"), false);
});

const synthetic = (base, sequence, state, more = {}) => ({ ...base, delivery: { source_instance: "fixture", sequence },
  arms: { control: { ...base.arms.control, state } }, ...more });
function bridgeOptions(frame, extra = {}) {
  return { source: { captureResolved: async () => frame, captureGeneration: async () => frame },
    providerVersion: async () => null, recordResolved() {}, pendingCapacity: 10_000, now: () => now, sourceInstance: "bridge-fixture", ...extra };
}

test("bridge delivers historical frames in FIFO order, independently of source clock and feedback freshness", async () => {
  const r = await running();
  const base = await r.sink.captureResolved(r.s.agent_id);
  let release;
  const deferred = new Promise((resolve) => { release = resolve; });
  const frames = [];
  const bridge = new StatusAnalyticsBridge(bridgeOptions(base, { source: { captureResolved: async () => base, captureGeneration: () => deferred }, recordResolved: (frame) => frames.push(frame) }));
  bridge.afterCommit({ ref: base.ref, reason: "committed" });
  await Promise.resolve();
  bridge.resolved(synthetic(base, 1, "blocked", { resolved_at: now - 5000 }));
  bridge.resolved(synthetic(base, 2, "waiting_input", { resolved_at: now - 9000, ref: { ...base.ref, runtime_epoch: base.ref.runtime_epoch + 1, runtime_id: "next-runtime" } }));
  release(synthetic(base, 90, "running"));
  await bridge.idle();
  assert.deepEqual(frames.map((frame) => frame.arms.control.state), ["blocked", "waiting_input"]);
  assert.deepEqual(frames.map((frame) => frame.delivery.sequence), [1, 2]);
  assert.equal(frames[0].ref.runtime_id, base.ref.runtime_id, "historical frame is not rebound to the newest ref");
  assert.equal(frames[1].ref.runtime_id, "next-runtime");
  bridge.close();
});

test("due unchanged policy boundary waits for an existing callback; passive feedback capture does not sample", async () => {
  const r = await running();
  await report(r);
  const frames = [];
  let bridge;
  bridge = new StatusAnalyticsBridge({ ...bridgeOptions(null), source: r.sink, recordResolved: (frame) => frames.push(frame) });
  const first = await r.sink.captureResolved(r.s.agent_id);
  assert.ok(first.next_boundary_at > now);
  bridge.resolved(first);
  await bridge.idle();
  assert.equal(frames.length, 1);
  now = first.next_boundary_at + 1;
  assert.equal(frames.length, 1, "advancing a fake clock alone has no callback or autonomous timer");
  assert.equal((await bridge.captureStatus(r.s.agent_id)).resolved.arms.control.corroboration, "unverified");
  assert.equal(frames.length, 1, "explicit feedback capture is passive");
  bridge.afterCommit({ ref: first.ref, reason: "committed" });
  await bridge.idle();
  assert.equal(frames.length, 2);
  assert.equal(frames[1].arms.control.corroboration, "unverified");
  assert.equal(frames[1].arms.control.source, "hook");
  bridge.close();
});

test("bridge bounds pending work, counts overflow, and isolates synchronous/asynchronous listeners and diagnostics", async () => {
  const r = await running();
  const base = await r.sink.captureResolved(r.s.agent_id);
  let release;
  const deferred = new Promise((resolve) => { release = resolve; });
  const drops = [];
  const values = [];
  const bridge = new StatusAnalyticsBridge(bridgeOptions(base, { pendingCapacity: 2,
    source: { captureResolved: async () => base, captureGeneration: () => deferred },
    recordResolved(frame) { values.push(frame.arms.control.state); if (values.length === 1) throw new Error("consumer only"); return Promise.reject(new Error("consumer promise only")); },
    dropped(reason) { drops.push(reason); throw new Error("diagnostic only"); } }));
  bridge.afterCommit({ ref: base.ref, reason: "committed" });
  await Promise.resolve();
  bridge.resolved(synthetic(base, 1, "running"));
  bridge.resolved(synthetic(base, 2, "blocked"));
  bridge.resolved(synthetic(base, 3, "waiting_input"));
  release(synthetic(base, 10, "running"));
  await bridge.idle();
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.deepEqual(values, ["blocked", "waiting_input"]);
  assert.equal(drops.filter((kind) => kind === "overflow").length, 1);
  assert.equal(drops.filter((kind) => kind === "notification_failed").length, 2);
  bridge.close();
  bridge.resolved(synthetic(base, 4, "running"));
  assert.equal(drops.at(-1), "closed");
});

test("feedback version join receives exact ref and preserves genuine unknown; lookup refusal never falls back to latest", async () => {
  const r = await running();
  const frame = await r.sink.captureResolved(r.s.agent_id);
  const seen = [];
  const bridge = new StatusAnalyticsBridge(bridgeOptions(frame, { providerVersion: async (ref) => { seen.push(ref); return "0.165.0"; } }));
  const capture = await bridge.captureStatus(r.s.agent_id);
  assert.deepEqual(seen, [frame.ref]);
  assert.equal(capture.provider_version, "0.165.0");
  bridge.close();
  const unknown = new StatusAnalyticsBridge(bridgeOptions(frame));
  assert.equal((await unknown.captureStatus(r.s.agent_id)).provider_version, null);
  unknown.close();
  const failed = new StatusAnalyticsBridge(bridgeOptions(frame, { providerVersion: async () => { throw new Error("recorded version lookup refused"); } }));
  await assert.rejects(failed.captureStatus(r.s.agent_id), /recorded version lookup refused/);
  failed.close();
});

test("duplicate notices and same tuple in a new generation retain generation keys; row dedup stays with analytics writer", async () => {
  const r = await running();
  const base = await r.sink.captureResolved(r.s.agent_id);
  const frames = [];
  const drops = [];
  const bridge = new StatusAnalyticsBridge(bridgeOptions(base, { recordResolved: (frame) => frames.push(frame), dropped: (reason) => drops.push(reason) }));
  const old = synthetic(base, 1, "running");
  bridge.resolved(old);
  bridge.resolved(old);
  bridge.resolved(synthetic(base, 2, "running", { ref: { ...base.ref, runtime_epoch: base.ref.runtime_epoch + 1, runtime_id: "new-generation" } }));
  await bridge.idle();
  assert.deepEqual(frames.map((frame) => frame.ref.runtime_id), [base.ref.runtime_id, "new-generation"]);
  assert.deepEqual(drops, ["duplicate_notice"]);
  bridge.close();
});

test("capture stamp selects the exact runtime policy and ignores diagnostic objects/text", async () => {
  const r = await running();
  const id = uuidv7();
  const payload = { runtime_id: r.s.runtime_id, runtime_epoch: r.s.runtime_epoch,
    launch: { runtime: { provider: "codex", version: "0.165.0", hooks: "enabled", hook_problems: ["fixture/path-A"] },
      hook_health: { health: "pending", reason: "fixture/path-A" } } };
  const insert = (op, body, created) => store.sql(
    "INSERT INTO operations (id,kind,phase,resource_id,recovery_payload,task_id,created_at,updated_at,finished_at) VALUES (?, 'session.spawn', 'applied', ?, ?, ?, ?, ?, ?)",
    op, r.s.session_id, JSON.stringify(body), r.s.task_id, created, created, created,
  );
  await insert(id, payload, 10);
  const before = await r.sink.captureResolved(r.s.agent_id);
  await insert(uuidv7(), { ...payload, runtime_id: uuidv7(), runtime_epoch: r.s.runtime_epoch + 1,
    launch: { runtime: { provider: "generic", version: "99.0.0", hooks: "off" } } }, 20);
  assert.equal((await r.sink.captureResolved(r.s.agent_id)).input_stamp, before.input_stamp);
  payload.launch.runtime.hook_problems = ["different/diagnostic/path"];
  payload.launch.hook_health.reason = "different/diagnostic/path";
  payload.launch.hook_health.extra = { path: "never-hashed" };
  await store.sql("UPDATE operations SET recovery_payload = ? WHERE id = ?", JSON.stringify(payload), id);
  assert.equal((await r.sink.captureResolved(r.s.agent_id)).input_stamp, before.input_stamp);
  payload.launch.hook_health.health = "unavailable";
  await store.sql("UPDATE operations SET recovery_payload = ? WHERE id = ?", JSON.stringify(payload), id);
  const health = await r.sink.captureResolved(r.s.agent_id);
  assert.notEqual(health.input_stamp, before.input_stamp);
  payload.launch.runtime.version = "0.165.1";
  await store.sql("UPDATE operations SET recovery_payload = ? WHERE id = ?", JSON.stringify(payload), id);
  assert.notEqual((await r.sink.captureResolved(r.s.agent_id)).input_stamp, health.input_stamp);
  payload.launch.runtime.provider = { diagnostic: "fixture/path-A" };
  payload.launch.runtime.version = { diagnostic: "fixture/path-A" };
  payload.launch.runtime.hooks = { diagnostic: "fixture/path-A" };
  payload.launch.hook_health.health = { diagnostic: "fixture/path-A" };
  await store.sql("UPDATE operations SET recovery_payload = ? WHERE id = ?", JSON.stringify(payload), id);
  const objects = await r.sink.captureResolved(r.s.agent_id);
  for (const field of ["provider", "version", "hooks"]) payload.launch.runtime[field].diagnostic = "different/diagnostic/path";
  payload.launch.hook_health.health.diagnostic = "different/diagnostic/path";
  await store.sql("UPDATE operations SET recovery_payload = ? WHERE id = ?", JSON.stringify(payload), id);
  assert.equal((await r.sink.captureResolved(r.s.agent_id)).input_stamp, objects.input_stamp);
});

const IGNORED_HOOKS = "Codex is ignoring 1 unrecognized configuration setting.\n session-flags: `hooks.state` is ignored.";

test("capture keeps old committed policy when memory becomes unavailable before its writer result is delivered", async () => {
  const r = await running();
  await report(r);
  const expected = await r.sink.captureResolved(r.s.agent_id);
  let release;
  let started;
  const blocked = new Promise((resolve) => { release = resolve; });
  const captured = new Promise((resolve) => { started = resolve; });
  const sink = new HookObservationSink({ codes: STORAGE_CODES, now: () => now,
    storage: { query: (...args) => store.storage.query(...args),
      async apply(name, args) {
        const result = await store.storage.apply(name, args);
        if (name === "attention.capture_status") { started(result.result); await blocked; }
        return result;
      } },
  });
  sink.launch(r.key, ENTRY);
  const pending = sink.captureResolved(r.s.agent_id);
  const inputs = await captured;
  assert.deepEqual(inputs.policy_inputs, { provider: "codex", version: "0.165.0", hooks: "enabled", health: "pending" });
  assert.equal(sink.launchOutput(r.key, IGNORED_HOOKS).health, "unavailable");
  const publicView = await sink.snapshot(r.s.agent_id);
  assert.equal(publicView.status.stale, true, "public rendering still uses immediate memory health");
  release();
  const frame = await pending;
  assert.deepEqual(frame.arms.control, expected.arms.control);
  assert.equal(frame.arms.control.stale, false);
  assert.equal(frame.input_stamp, expected.input_stamp);
  assert.equal(await guard(frame), true, "freshness binds committed policy, not pending memory health");
  assert.equal(JSON.stringify(inputs.policy_inputs).includes("hooks.state"), false);
});

test("historical committed capture retains its policy after end, adoption and a durable policy downgrade", async () => {
  const frames = [];
  const r = await running({ observer: { resolved: (frame) => frames.push(frame), invalidated() {} } });
  await report(r);
  const capture = await store.apply("attention.capture_status", { agent_id: r.s.agent_id });
  const expected = await r.sink.captureResolved(r.s.agent_id);
  frames.length = 0;
  r.sink.end(r.key);
  r.sink.launch(r.key, unknownEntry("codex", null, "macos"), { health: "unavailable", reason: "new registration" });
  await store.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.launch.hook_health.health', 'unavailable') WHERE id = ?", r.policyId);
  const current = await r.sink.captureResolved(r.s.agent_id);
  assert.equal(current.arms.control.stale, true);
  assert.notEqual(current.input_stamp, capture.input_stamp);
  assert.equal(await guard(expected), false, "true committed policy changes invalidate feedback");
  assert.equal(await store.apply("test.status_history_matches", capture.ref), true);
  r.sink.committed(capture);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].ref, capture.ref);
  assert.deepEqual(frames[0].arms.control, expected.arms.control);
  assert.equal(frames[0].input_stamp, capture.input_stamp);
  assert.equal(frames[0].next_boundary_at, expected.next_boundary_at);
  assert.equal(frames[0].arms.control.stale, false);
});
