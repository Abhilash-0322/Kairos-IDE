// EVIDENCE-ONLY, UNRUN. Apply with the separate binding patch after checkpoint/review.
// Real storage/Git + controlled files. No live Codex, hook inference, source-ranking or timers.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { UUID_V7_PATTERN, viewAt } from "@kairos/domain";
import { codexAdapter, loadManifest, locateRollout, selectEntry, statusPolicyFor } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { probeOwnRollout } from "../dist/launch/own-rollout-identity.js";
import { OwnRolloutIdentityCoordinator } from "../dist/launch/own-rollout-coordinator.js";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
const entry = selectEntry(loadManifest(), "codex", "0.165.0", "macos");
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function fixture(t) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-own-rollout-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const home = join(files.dir, "provider-home"); mkdirSync(home);
  const binding = { adapter: codexAdapter, prepare: async () => ({ entry, version: "0.165.0",
    request: { binary: "/fixture/codex", codex_home: realpathSync(home), tmp_roots: [], runtime_version: "0.165.0",
      argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] },
    env: { CODEX_HOME: { literal: realpathSync(home) } } }) };
  const { pipeline } = makePipeline(store, { host: fakeHost(), providers: { codex: binding } });
  const made = await pipeline.create(createBody(seeded, { provider: "codex", provider_options: {} }));
  const source = await store.query("launch.own_identity_source", { session_id: made.session_id });
  return { store, files, source, key: { session_id: source.session_id, runtime_epoch: source.runtime_epoch, runtime_id: source.runtime_id }, now: source.started_at + 1_000 };
}
function rollout(f, { id = uuidv7(), headerId = id, cwd = f.source.cwd, at = f.now } = {}) {
  const d = new Date(f.now);
  const parts = [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")];
  const dir = join(f.source.provider_home, "sessions", ...parts); mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${parts.join("-")}T00-00-00-${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: headerId, cwd }, timestamp: new Date(f.now).toISOString() }) + "\n");
  utimesSync(path, at / 1000, at / 1000);
  return { path, id };
}
const agent = (f) => f.store.query("agent.get", { agent_id: f.source.agent_id });
async function unknown(f, locate) {
  const before = await f.store.all("SELECT COUNT(*) AS n FROM observations");
  const answer = await probeOwnRollout(f.store.storage, f.key, f.now, locate);
  assert.equal(answer.bound, false);
  assert.equal((await agent(f)).provider_session_id, null);
  assert.deepEqual(await f.store.all("SELECT COUNT(*) AS n FROM observations"), before, "identity probing does not publish transcript status");
  assert.equal((await f.store.all("SELECT * FROM events WHERE type = 'agent.identity_bound' AND aggregate_id = ?", f.source.agent_id)).length, 0);
  return answer;
}
async function runtimeSnapshot(f) {
  const inputs = await f.store.query("attention.status_inputs", { agent_id: f.source.agent_id });
  assert.notEqual(inputs.tracker, null);
  const tracker = { ...inputs.tracker }; delete tracker.observations;
  return {
    session: await f.store.all("SELECT * FROM sessions WHERE id = ?", f.key.session_id),
    sessionEvents: await f.store.all("SELECT * FROM events WHERE aggregate_id = ? ORDER BY seq", f.key.session_id),
    tracker, // Includes snapshot, provenance, since, driven_at, ended and completion.
    view: viewAt(inputs.tracker, f.now, statusPolicyFor(f.source.entry)),
    latest_completion: inputs.latest_completion,
  };
}
const observationRows = (f) => f.store.all("SELECT * FROM observations WHERE agent_id = ? ORDER BY id", f.source.agent_id);
const allEvents = (f) => f.store.all("SELECT * FROM events ORDER BY seq");
async function assertIdentityObservation(f, before, threadId, lower, upper) {
  const after = await observationRows(f);
  const oldIds = new Set(before.map((row) => row.id));
  assert.deepEqual(after.filter((row) => oldIds.has(row.id)), before, "existing observations remain byte-for-byte unchanged");
  const added = after.filter((row) => !oldIds.has(row.id));
  assert.equal(added.length, 1, "one durable identity-only observation commits");
  const [row] = added;
  assert.match(row.id, UUID_V7_PATTERN);
  assert.equal(row.agent_id, f.source.agent_id);
  assert.equal(row.source, "transcript");
  assert.ok(Number.isInteger(row.observed_at) && row.observed_at >= lower && row.observed_at <= upper, "writer time, not provider header time");
  assert.equal(row.expires_at, row.observed_at + statusPolicyFor(f.source.entry).sources.transcript.expiry_seconds * 1000);
  assert.deepEqual(JSON.parse(row.payload_json), {
    session_id: f.key.session_id, runtime_epoch: f.key.runtime_epoch,
    channel: "codex:rollout:session_meta", received_at: row.observed_at,
    state: null, provider_state: null, ends: null, activity: null,
    detail: { thread_id: threadId },
  }, "identity only: no path, prompt, token, runtime transition or coordinator watermark");
  return after;
}
function betweenReadAndBind(f, mutation) {
  const original = f.store.storage;
  return { query: (...args) => original.query(...args), command: (...args) => original.command(...args),
    apply: async (name, args) => { if (name === "launch.bind_own_rollout_identity") await mutation(); return original.apply(name, args); } };
}
test("current generation binds its unique own verified header once, with one identity-only observation and unchanged runtime status", async (t) => {
  const f = await fixture(t); const file = rollout(f);
  assert.equal(f.source.entry.identity.conversation_id_sources.state, "inferred", "specific verified leaves gate this route without promoting the source list");
  const before = await observationRows(f); const runtimeBefore = await runtimeSnapshot(f); const eventsBefore = await allEvents(f);
  const lower = Date.now();
  assert.equal((await probeOwnRollout(f.store.storage, f.key, f.now)).bound, true);
  const upper = Date.now();
  const committed = await assertIdentityObservation(f, before, file.id, lower, upper);
  assert.equal((await agent(f)).provider_session_id, file.id);
  assert.equal((await probeOwnRollout(f.store.storage, f.key, f.now)).already_recorded, true);
  assert.deepEqual(await observationRows(f), committed, "already-recorded replay appends no observation");
  assert.equal((await f.store.all("SELECT * FROM events WHERE type = 'agent.identity_bound' AND aggregate_id = ?", f.source.agent_id)).length, 1);
  assert.deepEqual((await allEvents(f)).slice(eventsBefore.length).map((event) => event.type), ["agent.identity_bound"], "only the ratified binding event is appended");
  assert.deepEqual(await runtimeSnapshot(f), runtimeBefore, "session row/revision/state, session events, resolver watermark and StatusView remain unchanged");
});
test("foreign cwd remains unknown", async (t) => { const f = await fixture(t); rollout(f, { cwd: "/foreign" }); await unknown(f); });
test("header ID mismatching the filename remains unknown", async (t) => { const f = await fixture(t); rollout(f, { headerId: uuidv7() }); await unknown(f); });
test("a named rollout symlink outside the verified provider home remains unknown", async (t) => {
  const f = await fixture(t); const file = rollout(f); const outside = join(f.files.dir, "outside.jsonl");
  renameSync(file.path, outside); symlinkSync(outside, file.path); await unknown(f);
});
test("a file older than the existing locator slack remains unknown", async (t) => {
  const f = await fixture(t); rollout(f, { at: f.source.started_at - 2_001 }); await unknown(f);
});
test("two matching own files remain ambiguous and unbound", async (t) => { const f = await fixture(t); rollout(f); rollout(f); await unknown(f); });
test("an inferred identity leaf never enables the reader or binder", async (t) => {
  const f = await fixture(t); rollout(f);
  await f.store.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.launch.manifest_entry.identity.rollout_session_meta_is_thread_id.state', 'inferred') WHERE id = ?", f.source.operation_id);
  let called = 0; await unknown(f, (opts) => { called += 1; return locateRollout(opts); }); assert.equal(called, 0);
  await f.store.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.launch.manifest_entry.identity.rollout_session_meta_is_thread_id.state', 'verified-local', '$.launch.manifest_entry.identity.transcript_path_pattern.state', 'inferred') WHERE id = ?", f.source.operation_id);
  await unknown(f, (opts) => { called += 1; return locateRollout(opts); }); assert.equal(called, 0);
});
test("an old record without effective provider_home never reconstructs HOME", async (t) => {
  const f = await fixture(t); rollout(f);
  await f.store.sql("UPDATE operations SET recovery_payload = json_remove(recovery_payload, '$.launch.provider_home') WHERE id = ?", f.source.operation_id);
  let called = 0; await unknown(f, (opts) => { called += 1; return locateRollout(opts); }); assert.equal(called, 0);
});
test("cwd replacement after locate cannot bind the unchanged identity string", async (t) => {
  const f = await fixture(t); const file = rollout(f); let calls = 0;
  await unknown(f, (opts) => { const result = locateRollout(opts); if (++calls === 1) writeFileSync(file.path, JSON.stringify({ type: "session_meta", payload: { id: file.id, cwd: "/foreign-after-locate" } }) + "\n"); return result; });
});
test("mtime made stale after locate is rejected by the repeated own-file validation", async (t) => {
  const f = await fixture(t); const file = rollout(f); let calls = 0;
  await unknown(f, (opts) => { const result = locateRollout(opts); if (++calls === 1) utimesSync(file.path, (f.source.started_at - 2_001) / 1000, (f.source.started_at - 2_001) / 1000); return result; });
});
test("path/header replacement after locate cannot bind a different file", async (t) => {
  const f = await fixture(t); const file = rollout(f); let calls = 0;
  await unknown(f, (opts) => { const result = locateRollout(opts); if (++calls === 1) { renameSync(file.path, join(dirname(file.path), "preserved-" + basename(file.path))); writeFileSync(file.path, JSON.stringify({ type: "session_meta", payload: { id: uuidv7(), cwd: f.source.cwd } }) + "\n"); } return result; });
});
test("generation changed after I/O cannot mutate identity", async (t) => {
  const f = await fixture(t); rollout(f);
  const storage = betweenReadAndBind(f, () => f.store.sql("UPDATE sessions SET epoch = epoch + 1, runtime_id = ? WHERE id = ?", uuidv7(), f.key.session_id));
  assert.equal((await probeOwnRollout(storage, f.key, f.now)).stale, true);
  assert.equal((await agent(f)).provider_session_id, null);
});
test("operation lost its current runtime match after I/O cannot bind", async (t) => {
  const f = await fixture(t); rollout(f);
  const storage = betweenReadAndBind(f, () => f.store.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.runtime_id', ?) WHERE id = ?", uuidv7(), f.source.operation_id));
  assert.equal((await probeOwnRollout(storage, f.key, f.now)).stale, true);
  assert.equal((await agent(f)).provider_session_id, null);
});
test("racing immutable identity is retained and commits its observation with the existing identity-conflict attention", async (t) => {
  const f = await fixture(t); const file = rollout(f); const existing = uuidv7();
  const before = await observationRows(f); const runtimeBefore = await runtimeSnapshot(f); const eventsBefore = await allEvents(f);
  const storage = betweenReadAndBind(f, () => f.store.run("agent.bind_provider_identity", { agent_id: f.source.agent_id, provider_session_id: existing }));
  const lower = Date.now();
  const result = await probeOwnRollout(storage, f.key, f.now);
  const upper = Date.now();
  assert.equal(result.bound, false); assert.equal(result.conflict, "agent_has_other");
  await assertIdentityObservation(f, before, file.id, lower, upper);
  assert.equal((await agent(f)).provider_session_id, existing); assert.notEqual(existing, file.id);
  const faults = await f.store.all("SELECT * FROM attention WHERE agent_id = ? AND reason = 'identity_conflict' AND resolved_at IS NULL", f.source.agent_id);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].session_id, f.key.session_id); assert.equal(faults[0].runtime_id, f.key.runtime_id);
  assert.equal(faults[0].kind, "runtime_fault"); assert.equal(faults[0].source, "coordinator");
  assert.equal(faults[0].channel, "kairosd:own-rollout");
  const addedEvents = (await allEvents(f)).slice(eventsBefore.length);
  assert.deepEqual(addedEvents.map((event) => event.type), ["agent.identity_bound", "attention.raised"], "the racing bind commits once; conflict emits only existing attention");
  assert.equal(JSON.parse(addedEvents[0].payload_json).provider_session_id, existing, "conflicting rollout never emits a second identity_bound");
  assert.equal(addedEvents[1].seq, faults[0].status_event_seq);
  assert.equal(JSON.parse(addedEvents[1].payload_json).reason, "identity_conflict");
  assert.deepEqual(await runtimeSnapshot(f), runtimeBefore, "conflict evidence/attention leave session revision/state/events and runtime status unchanged");
});
test("three named edges serialize on the supplied queue and repeated chunks/retries join", async () => {
  let queue = Promise.resolve(); let active = 0; let maxActive = 0; let calls = 0;
  const gate = deferred();
  const key = { session_id: uuidv7(), runtime_epoch: 1, runtime_id: uuidv7() };
  const coordinator = new OwnRolloutIdentityCoordinator({ enqueue: (work) => { const result = queue.then(work); queue = result.then(() => undefined); return result; },
    probe: async () => { calls += 1; active += 1; maxActive = Math.max(maxActive, active); await gate.promise; active -= 1; return { bound: false, unknown: true }; } });
  const attached = coordinator.schedule(key, "attached");
  for (let i = 0; i < 100; i += 1) coordinator.output(key);
  const resumed = Array.from({ length: 100 }, () => coordinator.schedule(key, "explicit_resume"));
  gate.resolve(); await Promise.all([attached, ...resumed]); await queue;
  assert.equal(calls, 3); assert.equal(maxActive, 1);
});
test("first output can precede registration; ended/stale generation output never probes", async () => {
  let calls = 0; let queue = Promise.resolve();
  const key = { session_id: uuidv7(), runtime_epoch: 1, runtime_id: uuidv7() };
  const c = new OwnRolloutIdentityCoordinator({ enqueue: (work) => { const result = queue.then(work); queue = result.then(() => undefined); return result; }, probe: async () => { calls += 1; return { bound: false, unknown: true }; } });
  c.output(key); c.output(key); assert.equal(calls, 0); c.register(key); await queue; assert.equal(calls, 1);
  c.end(key); c.output(key); await queue; assert.equal(calls, 1);
  const next = { ...key, runtime_epoch: 2, runtime_id: uuidv7() }; c.register(next);
  c.output(key); await queue; assert.equal(calls, 1);
  assert.equal((await c.schedule({ ...next, runtime_id: uuidv7() }, "attached")).stale, true);
  c.output(next); await queue; assert.equal(calls, 2);
});
test("queued first output followed by same-generation end before drain never probes or binds", async (t) => {
  const f = await fixture(t); rollout(f);
  const before = await observationRows(f); const gate = deferred(); let queue = gate.promise; let calls = 0;
  const c = new OwnRolloutIdentityCoordinator({
    enqueue: (work) => { const result = queue.then(work); queue = result.then(() => undefined); return result; },
    probe: async (key) => { calls += 1; return probeOwnRollout(f.store.storage, key, f.now); },
  });
  c.register(f.key); c.output(f.key); const queued = c.schedule(f.key, "first_output");
  c.end(f.key); gate.resolve();
  assert.deepEqual(await queued, { bound: false, unknown: true }); await queue;
  assert.equal(calls, 0, "end must be checked when the queued callback drains");
  assert.equal((await agent(f)).provider_session_id, null);
  assert.deepEqual(await observationRows(f), before);
  assert.equal((await f.store.all("SELECT * FROM events WHERE type = 'agent.identity_bound' AND aggregate_id = ?", f.source.agent_id)).length, 0);
});
test("queued first output followed by supersession before drain never probes or binds the old generation", async (t) => {
  const f = await fixture(t); rollout(f);
  const before = await observationRows(f); const gate = deferred(); let queue = gate.promise; let calls = 0;
  const c = new OwnRolloutIdentityCoordinator({
    enqueue: (work) => { const result = queue.then(work); queue = result.then(() => undefined); return result; },
    probe: async (key) => { calls += 1; return probeOwnRollout(f.store.storage, key, f.now); },
  });
  c.register(f.key); c.output(f.key); const queued = c.schedule(f.key, "first_output");
  c.register({ ...f.key, runtime_epoch: f.key.runtime_epoch + 1, runtime_id: uuidv7() }); gate.resolve();
  assert.deepEqual(await queued, { bound: false, stale: true }); await queue;
  assert.equal(calls, 0, "supersession must be checked before file I/O, independently of writer checks");
  assert.equal((await agent(f)).provider_session_id, null);
  assert.deepEqual(await observationRows(f), before);
  assert.equal((await f.store.all("SELECT * FROM events WHERE type = 'agent.identity_bound' AND aggregate_id = ?", f.source.agent_id)).length, 0);
});
test("explicit resume may still probe and bind the current generation after end", async (t) => {
  const f = await fixture(t); const file = rollout(f); let queue = Promise.resolve(); let calls = 0;
  const c = new OwnRolloutIdentityCoordinator({
    enqueue: (work) => { const result = queue.then(work); queue = result.then(() => undefined); return result; },
    probe: async (key) => { calls += 1; return probeOwnRollout(f.store.storage, key, f.now); },
  });
  c.register(f.key); c.end(f.key); c.output(f.key);
  assert.equal((await c.schedule(f.key, "explicit_resume")).bound, true); await queue;
  assert.equal(calls, 1); assert.equal((await agent(f)).provider_session_id, file.id);
  assert.equal((await observationRows(f)).length, 1);
});
