// Focused service/adapter contracts. Fake storage here is UNIT evidence only.
// Actual producer/native/storage proof belongs to the launch owner's single combined fixture.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { UsageService } from "../dist/usage.js";
import { createUsageAnalyticsAdapter } from "../dist/usage-adapter.js";
import { HandlerRegistry, KspFailure } from "../dist/ksp/handlers.js";
import { registerUsage } from "../dist/ksp/usage.js";
import { normalizeUsageEvent, parseStatusMark, parseUsageQuery } from "@kairos/analytics";

const status = (state = "running", extra = {}) => ({ state, activity: "known", source: "process", channel: "kairosd:process",
  since: "2026-11-20T00:00:00.000Z", confirmed_at: "2026-11-20T00:00:00.000Z", stale: false,
  provider_state: null, corroboration: "not_required", ended: null, exit_code: null, completion: null, wait_reason: state === "waiting_input" ? "turn_end" : null, ...extra });
const ref = () => ({ task_id: uuidv7(), agent_id: uuidv7(), session_id: uuidv7(), runtime_id: uuidv7(), runtime_epoch: 1, provider: "generic" });
const manifest = (r = ref()) => ({ version: 1, ...r, ts: 1_800_000_000_000, agent_launch_event_id: uuidv7(), scoped_context_event_id: uuidv7(),
  provider_version: null, model: null, prompt_characters: 6, prompt_coverage: "kairos_provided_only", whole_provider_prompt_characters: null,
  scoped_context_characters: 6, context_metadata: "selector", x_tokens: 800, cap_tokens: 799, selected_facts: 1, excluded_facts: 0 });
const frame = (r = ref(), sequence = 1, arms = { control: status() }) => ({ ref: r, resolved_at: 1_800_000_000_000,
  session_revision: 1, observation_cursor: null, input_stamp: "a".repeat(64), shown_arm: "control", arms,
  delivery: { source_instance: "fixture-source", sequence }, next_boundary_at: null });

function storage({ fail } = {}) {
  const calls = [];
  return { calls,
    async apply(name, args) {
      calls.push([name, args]);
      if (fail) throw fail;
      if (name.endsWith("append_batch")) return { result: { accepted: args.rows.length, dropped: [] } };
      if (name === "status.feedback.append") return { result: { feedback_id: args.id, observation_cursor: args.capture.observation_cursor } };
      throw new Error("unexpected unit storage call");
    },
    async query() { return { rows: [], data_quality: [] }; },
  };
}
const service = (store, options = {}) => new UsageService(store, { newId: uuidv7, expiryJobMs: 0, ...options });
const rowsOf = (store, name) => store.calls.filter(([kind]) => kind === name).flatMap(([, args]) => args.rows);

test("automatic port maps only count metadata and reoffers unchanged IDs without throwing", async () => {
  const store = storage();
  const s = service(store, { trace() { throw new Error("observer failure"); } });
  const m = manifest();
  assert.equal(s.recordLaunch(m), undefined);
  assert.equal(s.recordLaunch(m), undefined);
  s.recordLaunch({ ...m, prompt: "PRIVATE-CANARY" });
  s.recordLaunch({ ...m, context_metadata: "selector", selected_facts: null });
  await s.close();
  const rows = rowsOf(store, "usage.append_batch");
  assert.deepEqual(rows.map((r) => r.id), [m.agent_launch_event_id, m.scoped_context_event_id, m.agent_launch_event_id, m.scoped_context_event_id]);
  assert.ok(rows.every((r) => r.revision === 1 && r.ts === m.ts && r.run_id === m.runtime_id && r.task_id === m.task_id));
  assert.ok(rows.every((r) => r.actual_input_tokens === null && r.actual_output_tokens === null));
  assert.ok(!JSON.stringify(rows).includes("PRIVATE-CANARY"));
  assert.equal(s.counters.usage_events.invalid, 4);
});

test("status delivery suppresses duplicate/refresh frames but preserves distinct generation and internal historical identity", async () => {
  const store = storage();
  const s = service(store);
  const r = ref();
  s.recordResolved(frame(r, 1));
  s.recordResolved(frame(r, 1));
  s.recordResolved(frame(r, 2, { control: status("running", { confirmed_at: "2026-11-20T00:00:01.000Z" }) }));
  s.recordResolved(frame(r, 3, { control: status("waiting_input") }));
  const next = { ...r, runtime_epoch: 2, runtime_id: uuidv7() };
  s.recordResolved(frame(next, 4, { control: status("waiting_input") }));
  // A later offered historical terminal frame retains its own generation, never the new one.
  s.recordResolved(frame(r, 5, { control: status("sleeping") }));
  s.recordResolved(frame(next, 3)); // Reordered delivery is not a source-clock comparison.
  await s.close();
  const rows = rowsOf(store, "status.samples.append_batch");
  assert.deepEqual(rows.map((r) => r.runtime_epoch), [1, 1, 2, 1]);
  assert.deepEqual(rows.map((r) => r.generation.runtime_id), [r.runtime_id, r.runtime_id, next.runtime_id, r.runtime_id]);
  assert.equal(s.counters.status_samples.duplicates, 1);
  assert.equal(s.counters.status_samples.invalid, 1);
});

test("feedback awaits one canonical capture and keeps client shown separate from receipt arms", async () => {
  const store = storage();
  const r = ref();
  let calls = 0;
  const resolved = frame(r);
  const s = service(store, { captureStatus: async (agentId) => { calls += 1; assert.equal(agentId, r.agent_id); return { resolved, provider_version: null }; } });
  const shown = status("waiting_input");
  const result = await s.feedback({ agent_id: r.agent_id, verdict: "right", correct: null, note: null, surface: "cli", shown });
  assert.equal(calls, 1);
  const [, input] = store.calls.find(([name]) => name === "status.feedback.append");
  assert.deepEqual(input.shown_view, shown);
  assert.deepEqual(input.arms, resolved.arms);
  assert.deepEqual(input.capture.ref, r);
  assert.equal(input.provider_version, null);
  assert.equal(result.feedback_id, input.id, "this is the internal service audit result, not the KSP wire body");
  assert.equal(result.observation_cursor, null);
  await s.close();
});

test("busy capture fails once with existing mapped E_BUSY; no recapture/rebind or empty-arm fallback", async () => {
  let captures = 0;
  const r = ref();
  const s = service(storage({ fail: Object.assign(new Error("stale snapshot"), { code: "E_BUSY" }) }), {
    captureStatus: async () => { captures += 1; return { resolved: frame(r), provider_version: null }; },
  });
  const mark = { agent_id: r.agent_id, verdict: "right", correct: null, note: null, surface: "cli", shown: status() };
  await assert.rejects(s.feedback(mark), (e) => e instanceof KspFailure && e.error.code === "E_BUSY" && e.error.retryable === true);
  assert.equal(captures, 1);
  await s.close();
  const absent = service(storage(), { captureStatus: async () => null });
  await assert.rejects(absent.feedback(mark), (e) => e instanceof KspFailure && e.error.code === "E_NOT_FOUND");
  await absent.close();
});

test("optional adapter counts unavailable/disabled and isolates throws and rejected void implementations", async () => {
  const adapter = createUsageAnalyticsAdapter({ current: () => null, dropped() { throw new Error("observer"); } });
  assert.equal(adapter.recordLaunch(manifest()), undefined);
  adapter.recordResolved(frame());
  assert.equal(adapter.counters.usage_events.unavailable, 2);
  assert.equal(adapter.counters.status_samples.unavailable, 1);
  const disabled = createUsageAnalyticsAdapter({ current() { throw new Error("must not resolve service"); }, enabled: () => false, dropped() {} });
  disabled.recordLaunch(manifest());
  assert.equal(disabled.counters.usage_events.disabled, 2);
  const failed = createUsageAnalyticsAdapter({ current: () => ({ recordLaunch() { return Promise.reject(new Error("accidentally async")); } }), dropped() {} });
  failed.recordLaunch(manifest());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failed.counters.usage_events.write_failed, 2);
});

test("wire projection ignores schema unknowns while retaining malformed known values and every detail entry", async () => {
  const handlers = new HandlerRegistry();
  const seen = [];
  const result = { rows: [{ key: {}, estimated_input_tokens: 2, estimate_method: "chars/4" }], data_quality: [] };
  const fake = { record: (body, binding) => seen.push(["record", body, binding]),
    query: async (body) => { seen.push(["query", body]); return result; },
    feedback: async (body) => { seen.push(["feedback", body]); return { feedback_id: "internal", observation_cursor: "audit" }; } };
  registerUsage(handlers, () => fake, async () => fake);
  const request = { binding: null };
  const detail = { arbitrary_label: "retained", bad_nested: { must: "remain invalid" }, future_metric: 0 };
  const record = { id: "e1", ts: 0, source: "kairosd", component: "agent_launch", characters: 6, component_detail: detail };
  assert.deepEqual(handlers.get("usage.record").handler(request, { ...record, prompt: "WIRE-UNKNOWN-CANARY", estimated_input_tokens: 999 }), {});
  assert.deepEqual(seen[0][1], record);
  assert.strictEqual(seen[0][1].component_detail, detail);
  assert.equal(normalizeUsageEvent(seen[0][1]).ok, false, "invalid dictionary values survive to strict normalization");
  assert.equal(normalizeUsageEvent({ ...record, component_detail: { future_metric: 0 }, private_unknown: 1 }).ok, false);
  const query = { group_by: ["task"], from: 0, to: 1, filter: { provider: 42, future: "ignored" }, future: 1 };
  assert.strictEqual(await handlers.get("usage.query").handler(request, query), result, "aggregate estimate label stays public");
  assert.deepEqual(seen[1][1], { group_by: ["task"], from: 0, to: 1, filter: { provider: 42 } });
  assert.equal(parseUsageQuery(seen[1][1]).ok, false);
  const completion = { completion_id: "completion-1", verified: true };
  const mark = { agent_id: "agent-1", verdict: "right", correct: null, note: null, surface: "cli", shown: status("done", { completion }) };
  assert.deepEqual(await handlers.get("status.feedback").handler(request, { ...mark, arms: { fake: status() },
    shown: { ...mark.shown, future: 1, completion: { ...completion, future: 1 } } }), {});
  assert.deepEqual(seen[2][1], mark);
  assert.equal(parseStatusMark({ ...mark, private_unknown: 1 }).ok, false);
  for (const bad of [null, [], 42, "bad"]) {
    await handlers.get("usage.query").handler(request, { group_by: [], from: 0, to: 1, filter: bad });
    assert.strictEqual(seen.at(-1)[1].filter, bad);
    await handlers.get("status.feedback").handler(request, { ...mark, shown: bad });
    assert.strictEqual(seen.at(-1)[1].shown, bad);
    assert.equal(parseStatusMark(seen.at(-1)[1]).ok, false);
    await handlers.get("status.feedback").handler(request, { ...mark, shown: { ...mark.shown, completion: bad } });
    assert.strictEqual(seen.at(-1)[1].shown.completion, bad);
    if (bad !== null) assert.equal(parseStatusMark(seen.at(-1)[1]).ok, false);
  }
});

test("wire feedback waits for committed internal result then exposes only empty ACK and propagates refusal", async () => {
  const handlers = new HandlerRegistry();
  let release;
  const commit = new Promise((resolve) => { release = resolve; });
  let committed = false;
  let refused = false;
  const fake = { feedback: async () => {
    await commit;
    if (refused) throw new KspFailure({ code: "E_BUSY", message: "stale", retryable: true });
    committed = true;
    return { feedback_id: "private-id", observation_cursor: "private-cursor" };
  } };
  registerUsage(handlers, () => fake, async () => fake);
  const ack = handlers.get("status.feedback").handler({ binding: null }, {});
  assert.equal(committed, false);
  release();
  assert.deepEqual(await ack, {});
  assert.equal(committed, true);
  refused = true;
  await assert.rejects(handlers.get("status.feedback").handler({ binding: null }, {}), (e) => e instanceof KspFailure && e.error.code === "E_BUSY");
});

test("preinit wire telemetry retains no records or per-record ready callbacks and reads distinguish readiness", async () => {
  const handlers = new HandlerRegistry();
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  let readyCalls = 0;
  let current = null;
  const registration = registerUsage(handlers, () => current, () => { readyCalls += 1; return ready; }, { dropped() { throw new Error("observer"); } });
  const record = handlers.get("usage.record").handler;
  for (let i = 0; i < 20_000; i += 1) assert.deepEqual(record({ binding: null }, { ignored: i }), {});
  assert.equal(readyCalls, 1);
  assert.deepEqual(registration.counters, { recorded: 20_000, unavailable: 20_000 });
  for (const kind of ["usage.query", "status.feedback"]) {
    await assert.rejects(handlers.get(kind).handler({ binding: null }, {}), (e) => e.error.code === "E_NOT_READY");
  }
  let records = 0;
  current = { record() { records += 1; }, query: async () => ({ rows: [], data_quality: [] }) };
  assert.deepEqual(await handlers.get("usage.query").handler({ binding: null }, {}), { rows: [], data_quality: [] }, "reader available before recovery completes");
  release(current);
  await ready;
  assert.equal(records, 0, "no startup replay");
  record({ binding: null }, {});
  assert.equal(records, 1);
  current = null;
  for (const kind of ["usage.query", "status.feedback"]) {
    await assert.rejects(handlers.get(kind).handler({ binding: null }, {}), (e) => e.error.code === "E_INTERNAL");
  }
  assert.equal(readyCalls, 1);
  const failedHandlers = new HandlerRegistry();
  registerUsage(failedHandlers, () => null, () => Promise.reject(new Error("startup failed")));
  await Promise.resolve();
  await assert.rejects(failedHandlers.get("usage.query").handler({ binding: null }, {}), (e) => e.error.code === "E_INTERNAL");
});
