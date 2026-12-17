// Outline 1.8 in kairosd: the usage service and its KSP handlers (usage.record, usage.query,
// status.feedback) against a fake storage, so faults can be injected. The real storage path is
// packages/analytics/test/store.test.mjs. Counts only: no timing number here is evidence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HandlerRegistry, KspFailure } from "../dist/ksp/handlers.js";
import { registerUsage } from "../dist/ksp/usage.js";
import { UsageService } from "../dist/usage.js";

const event = (i, extra = {}) => ({ id: `e${i}`, ts: 1_700_000_000_000, source: "kairosd", component: "agent_launch", characters: 8, ...extra });
const view = (state = "running") => ({
  state,
  activity: "known",
  source: "hook",
  channel: "codex:hook:Stop",
  since: "2026-11-18T20:00:00.000Z",
  confirmed_at: "2026-11-18T20:00:05.000Z",
  stale: false,
  provider_state: null,
  corroboration: "not_required",
  ended: null,
  exit_code: null,
  completion: null,
  wait_reason: state === "waiting_input" ? "turn_end" : null,
});

function fakeStorage({ fail = null } = {}) {
  const calls = [];
  return {
    calls,
    async apply(name, args) {
      calls.push([name, args]);
      if (fail) throw fail;
      if (name === "usage.append_batch" || name === "status.samples.append_batch") return { result: { accepted: args.rows.length, dropped: [] } };
      if (name === "status.feedback.append") return { result: { feedback_id: args.id, task_id: "t", session_id: "s", runtime_epoch: 1, observation_cursor: "o1" } };
      if (name === "status.expiry_estimates.compute") return { result: [{}, {}] };
      throw new Error(`unexpected ${name}`);
    },
    async query(name, params) {
      calls.push([name, params]);
      if (fail) throw fail;
      return { rows: [], data_quality: [] };
    },
  };
}

let n = 0;
const service = (storage, extra = {}) => new UsageService(storage, { newId: () => `id-${(n += 1)}`, batchMs: 1, expiryJobMs: 0, ...extra });

test("M10-C8 (count half): usage.record answers {} for 1,000 of 1,000 calls with analytics failing, and counts every drop", async () => {
  const storage = fakeStorage({ fail: Object.assign(new Error("injected"), { code: "S_IO" }) });
  const s = service(storage);
  const handlers = new HandlerRegistry();
  registerUsage(handlers, () => s, async () => s);
  const record = handlers.get("usage.record").handler;
  let answered = 0;
  for (let i = 0; i < 1000; i += 1) {
    const out = record({ binding: null }, event(i));
    assert.ok(!(out instanceof Promise), "usage.record answers synchronously");
    if (JSON.stringify(out) === "{}") answered += 1;
  }
  await s.close();
  console.log(`# M10-C8 analytics failed: answered=${answered}/1000 write_failed=${s.counters.usage_events.write_failed}`);
  assert.equal(answered, 1000);
  assert.equal(s.counters.usage_events.write_failed, 1000);
});

test("M10-C8 (count half): with the queue full, usage.record still answers {} and the oldest rows drop, counted", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const storage = fakeStorage();
  const apply = storage.apply.bind(storage);
  storage.apply = async (name, args) => {
    await gate;
    return apply(name, args);
  };
  const s = service(storage);
  const handlers = new HandlerRegistry();
  registerUsage(handlers, () => s, async () => s);
  const record = handlers.get("usage.record").handler;
  let answered = 0;
  for (let i = 0; i < 10_200 + 1000; i += 1) if (JSON.stringify(record({ binding: null }, event(i))) === "{}") answered += 1;
  console.log(`# M10-C8 queue full: answered=${answered}/11200 overflow=${s.counters.usage_events.overflow}`);
  assert.equal(answered, 11_200);
  assert.equal(s.counters.usage_events.overflow, 1000);
  release();
  await s.close();
  assert.equal(s.counters.usage_events.accepted, 10_200);
});

test("usage.record before storage opens drops and counts without retaining a startup backlog", async () => {
  const handlers = new HandlerRegistry();
  let resolve;
  const ready = new Promise((r) => (resolve = r));
  const registration = registerUsage(handlers, () => null, () => ready);
  assert.deepEqual(handlers.get("usage.record").handler({ binding: null }, event(1)), {});
  const storage = fakeStorage();
  const s = service(storage);
  resolve(s);
  await ready;
  await new Promise((r) => setImmediate(r));
  await s.close();
  assert.equal(s.counters.usage_events.accepted, 0);
  assert.deepEqual(registration.counters, { recorded: 1, unavailable: 1 });
});

test("with analytics unavailable, usage.record still answers {} and the reads answer E_INTERNAL instead of waiting", async () => {
  const handlers = new HandlerRegistry();
  registerUsage(handlers, () => null, async () => null);
  await Promise.resolve(); // Completed-unavailable, distinct from initialization still pending.
  assert.deepEqual(handlers.get("usage.record").handler({ binding: null }, event(1)), {});
  await assert.rejects(handlers.get("usage.query").handler({ binding: null }, {}), (e) => e instanceof KspFailure && e.error.code === "E_INTERNAL");
  await assert.rejects(handlers.get("status.feedback").handler({ binding: null }, {}), (e) => e instanceof KspFailure && e.error.code === "E_INTERNAL");
});

test("a hook-role caller records only for its own task", async () => {
  const storage = fakeStorage();
  const s = service(storage);
  const binding = { kind: "report", task_id: "task-a", agent_id: "a", session_id: "s", runtime_epoch: 1 };
  s.record(event(1), binding);
  s.record(event(2, { task_id: "task-a" }), binding);
  s.record(event(3, { task_id: "task-b" }), binding);
  await s.close();
  const rows = storage.calls.filter(([name]) => name === "usage.append_batch").flatMap(([, a]) => a.rows);
  assert.deepEqual(rows.map((r) => [r.id, r.task_id]), [["e1", "task-a"], ["e2", "task-a"]]);
  assert.equal(s.counters.usage_events.invalid, 1);
});

test("status.feedback: validated, stamped with the display arm and every arm at receipt; refusals map to KSP codes", async () => {
  const storage = fakeStorage();
  const s = service(storage, { displayArm: "control", arms: () => ({ control: view("running"), "transcript-first": view("waiting_input") }), providerVersion: () => "0.63.0", now: () => 42 });
  const handlers = new HandlerRegistry();
  registerUsage(handlers, () => s, async () => s);
  const feedback = handlers.get("status.feedback").handler;
  const out = await feedback({ binding: null }, { agent_id: "agent-1", verdict: "wrong", correct: "waiting_input", note: "was waiting", surface: "header", shown: view("running") });
  assert.deepEqual(out, {}, "the public wire ACK is empty; internal audit IDs stay in the service");
  const [, input] = storage.calls.find(([name]) => name === "status.feedback.append");
  assert.equal(input.shown_arm, "control");
  assert.equal(input.ts, 42);
  assert.equal(input.provider_version, "0.63.0");
  assert.deepEqual(Object.keys(input.arms), ["control", "transcript-first"]);
  const refusal = async (body) => {
    try {
      await feedback({ binding: null }, body);
      return null;
    } catch (error) {
      assert.ok(error instanceof KspFailure);
      return error.error.code;
    }
  };
  assert.equal(await refusal({ agent_id: "a", verdict: "wrong", correct: null, note: null, surface: "header", shown: view() }), "E_INVALID_ARGUMENT");
  assert.equal(await refusal({ agent_id: "a", verdict: "right", correct: null, note: null, surface: "header", shown: { state: "running" } }), "E_INVALID_ARGUMENT");
  assert.equal(await refusal({ agent_id: "a", verdict: "right", correct: null, note: "x".repeat(281), surface: "cli", shown: view() }), "E_INVALID_ARGUMENT");
  const notFound = service({ ...fakeStorage(), apply: async () => Promise.reject(Object.assign(new Error("no agent"), { code: "E_NOT_FOUND" })) });
  await assert.rejects(notFound.feedback({ agent_id: "a", verdict: "right", correct: null, note: null, surface: "cli", shown: view() }), (e) => e.error.code === "E_NOT_FOUND");
  await s.close();
});

test("usage.query passes through; storage refusals map to KSP codes, never raw S_* codes", async () => {
  const ok = service(fakeStorage());
  assert.deepEqual(await ok.query({ group_by: ["task"], from: 0, to: 1 }), { rows: [], data_quality: [] });
  const invalid = service(fakeStorage({ fail: Object.assign(new Error("bad group"), { code: "E_INVALID_ARGUMENT" }) }));
  await assert.rejects(invalid.query({}), (e) => e.error.code === "E_INVALID_ARGUMENT");
  const busy = service(fakeStorage({ fail: Object.assign(new Error("busy"), { code: "S_BUSY" }) }));
  await assert.rejects(busy.query({}), (e) => e.error.code === "E_BUSY");
  const odd = service(fakeStorage({ fail: Object.assign(new Error("odd"), { code: "E_NOT_A_KSP_CODE" }) }));
  await assert.rejects(odd.query({}), (e) => e.error.code === "E_INTERNAL");
});

test("status samples: one row per tuple change; the S2 job never throws", async () => {
  const storage = fakeStorage();
  const s = service(storage);
  const session = { session_id: "s", runtime_epoch: 1 };
  s.sample("agent-1", session, { control: view("running") });
  s.sample("agent-1", session, { control: { ...view("running"), confirmed_at: "2026-11-18T20:09:00.000Z" } });
  s.sample("agent-1", session, { control: view("waiting_input") });
  await s.close();
  assert.equal(storage.calls.filter(([name]) => name === "status.samples.append_batch").flatMap(([, a]) => a.rows).length, 2);
  assert.equal(await s.computeExpiryEstimates(1), 2);
  const failing = service(fakeStorage({ fail: new Error("no table") }));
  assert.equal(await failing.computeExpiryEstimates(1), 0);
});
