// Outline 1.8 against the real storage workers (M5) with this item's migrations:
// M5-C15 (the count halves), M10-C7, M10-C9, M10-C10, append-only rules, and the AP-D5-6 tables.
// Timing is not evidence here (KAI-041 brief): latency halves wait for the quiet window.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import {
  GROUP_DIMENSIONS,
  UsageRecorder,
  adaptiveExpirySeconds,
  launchPromptEvent,
  normalizeUsageEvent,
  scopedContextEvent,
  StatusSampler,
  TelemetryQueue,
  validateSampleRow,
} from "@kairos/analytics";
import { openAnalyticsStore, view } from "./helpers.mjs";

let store;
let seeded;
before(async () => {
  store = await openAnalyticsStore();
  seeded = await store.seed({ tasks: 3, agents: 2 });
});
after(async () => {
  await store?.close();
});

const usageSink = (rows) => store.apply("usage.append_batch", { rows });
const row = (over) => {
  const r = normalizeUsageEvent({ id: randomUUID(), ts: Date.parse("2026-11-18T12:00:00.000Z"), source: "kairosd", component: "agent_launch", characters: 400, ...over });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  return r.row;
};
/** Deterministic pseudo-random sequence, so every run sees the same fixtures. */
function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

test("the migrations create usage_events and the three status-marker tables, all append-only", async () => {
  const tables = (await store.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('usage_events', 'status_feedback', 'status_samples', 'status_expiry_estimates') ORDER BY name")).map((r) => r.name);
  assert.deepEqual(tables, ["status_expiry_estimates", "status_feedback", "status_samples", "usage_events"]);
  const index = await store.all("SELECT sql FROM sqlite_schema WHERE name = 'usage_events_task_ts'");
  assert.match(index[0].sql, /usage_events\(task_id, ts\)/);
  const r = row({ task_id: seeded.tasks[0].task_id });
  assert.equal((await usageSink([r])).accepted, 1);
  await assert.rejects(store.sql("UPDATE usage_events SET characters = 0 WHERE id = ?", r.id), /append-only/);
  await assert.rejects(store.sql("DELETE FROM usage_events WHERE id = ?", r.id), /append-only/);
  await assert.rejects(store.sql("INSERT INTO usage_events (id, revision, ts, source, component, characters, estimated_input_tokens, estimate_method) VALUES ('x', 1, 1, 's', 'c', 1, 0, 'tiktoken')"), /CHECK/);
  // The status tables' triggers are exercised in their own tests, once rows exist (a trigger on
  // an empty table never fires, so checking here would prove nothing).
});

test("M5-C15: a 200-row batch holding 1 row with an unknown task_id commits the other 199, 20 of 20 trials", async () => {
  const task = seeded.tasks[1].task_id;
  const before_ = (await store.all("SELECT count(*) AS n FROM usage_events"))[0].n;
  let passed = 0;
  for (let trial = 0; trial < 20; trial += 1) {
    const rows = Array.from({ length: 200 }, () => row({ task_id: task }));
    const bad = (trial * 37) % 200;
    rows[bad] = row({ task_id: "00000000-0000-7000-8000-00000000dead" });
    const result = await usageSink(rows);
    if (result.accepted === 199 && result.dropped.length === 1 && result.dropped[0].index === bad && result.dropped[0].reason === "unknown task_id") passed += 1;
  }
  const added = (await store.all("SELECT count(*) AS n FROM usage_events"))[0].n - before_;
  console.log(`# M5-C15 batch trials: passed=${passed}/20 rows_committed=${added} (expected 3980)`);
  assert.equal(passed, 20);
  assert.equal(added, 20 * 199);
});

test("a row that passes the task check but fails a constraint is dropped alone; a replay is a duplicate, not a drop", async () => {
  const task = seeded.tasks[1].task_id;
  const good = row({ task_id: task });
  const broken = { ...row({ task_id: task }), estimate_method: "tiktoken" };
  const result = await usageSink([good, broken, row({ task_id: task }), null]);
  assert.equal(result.accepted, 2);
  assert.deepEqual(result.dropped.map((d) => d.index), [1, 3]);
  assert.match(result.dropped[0].reason, /CHECK/);
  const replay = await usageSink([good]);
  assert.deepEqual(replay, { accepted: 0, duplicates: 1, dropped: [] });
});

test("M5-C15 (count half): with batch failing by injection, 1,000 of 1,000 commands succeed", async () => {
  const recorder = new UsageRecorder(async () => {
    throw new Error("injected: batch fails");
  }, { batchMs: 1 });
  let succeeded = 0;
  for (let i = 0; i < 1000; i += 1) {
    // A usage.record body (the service computes the estimate), not a stored row.
    recorder.record({ id: randomUUID(), ts: Date.now(), source: "kairosd", component: "agent_launch", characters: 400, task_id: seeded.tasks[0].task_id });
    const name = `C15 project ${i}`;
    const out = await store.storage.command("project.create", { name }, { command_id: randomUUID(), command_type: "project.create", input_hash: name, client_role: "test" });
    if (out.result?.project_id) succeeded += 1;
  }
  await recorder.flush();
  console.log(`# M5-C15 injection: commands_succeeded=${succeeded}/1000 telemetry_write_failed=${recorder.counters.write_failed}`);
  assert.equal(succeeded, 1000);
  assert.equal(recorder.counters.invalid, 0);
  assert.equal(recorder.counters.write_failed, 1000);
});

test("M10-C7: a seeded canary in 1,000 launch prompts appears in no usage_events row", async () => {
  const canary = `CANARY-${randomUUID()}`;
  const recorder = new UsageRecorder(usageSink);
  const t = seeded.tasks[2];
  for (let i = 0; i < 1000; i += 1) {
    const prompt = `You are agent ${i}. ${canary} Secret plan: ${canary.repeat(i % 3)} 😀`;
    const base = { ts: Date.parse("2026-11-18T13:00:00.000Z") + i, task_id: t.task_id, run_id: t.agents[i % 2].runtime_id, provider: "codex", model: "gpt-5.1-codex" };
    recorder.record(launchPromptEvent({ ...base, id: `c7-launch-${i}`, prompt }));
    recorder.record(scopedContextEvent({ ...base, id: `c7-scoped-${i}`, scopedBlock: `- fact ${canary}`, x_tokens: 800, cap_tokens: 799, selected_facts: 2, excluded_facts: i % 4 }));
    // A caller that tries to smuggle text in is refused before it queues.
    recorder.record({ ...launchPromptEvent({ ...base, id: `c7-smuggle-${i}`, prompt }), note: prompt });
  }
  await recorder.close();
  const rows = await store.all("SELECT * FROM usage_events WHERE id LIKE 'c7-%'");
  const hits = rows.filter((r) => JSON.stringify(r).includes(canary)).length;
  const anywhere = (await store.all("SELECT count(*) AS n FROM usage_events WHERE instr(coalesce(component_detail_json, '') || id || source || component || coalesce(model, '') || coalesce(provider, ''), ?) > 0", canary))[0].n;
  console.log(`# M10-C7 canary: launches=1000 rows=${rows.length} rows_with_canary=${hits} sql_hits=${anywhere} smuggled_refused=${recorder.counters.invalid}`);
  assert.equal(rows.length, 2000);
  assert.equal(hits, 0);
  assert.equal(anywhere, 0);
  assert.equal(recorder.counters.invalid, 1000);
});

test("M10-C9: the highest revision wins in every aggregate, 100 fixtures", async () => {
  const rand = lcg(41);
  const window = { from: Date.parse("2026-12-01T00:00:00.000Z"), to: Date.parse("2026-12-08T00:00:00.000Z") };
  const providers = ["codex", "claude", "kimi"];
  const models = ["m-a", "m-b"];
  const latest = new Map();
  const rows = [];
  for (let f = 0; f < 100; f += 1) {
    const id = `c9-${f}`;
    const revisions = 1 + Math.floor(rand() * 4);
    const t = seeded.tasks[Math.floor(rand() * 3)];
    for (let rev = 1; rev <= revisions; rev += 1) {
      // A correction may change every value, including the day and the provider.
      const r = row({
        id,
        revision: rev,
        ts: window.from + Math.floor(rand() * 6 * 86_400_000),
        task_id: t.task_id,
        run_id: t.agents[Math.floor(rand() * 2)].runtime_id,
        provider: providers[Math.floor(rand() * 3)],
        model: models[Math.floor(rand() * 2)],
        characters: Math.floor(rand() * 4000),
        actual_input_tokens: rand() < 0.5 ? null : Math.floor(rand() * 5000),
        actual_output_tokens: rand() < 0.5 ? null : Math.floor(rand() * 500),
        cached_input_tokens: rand() < 0.5 ? null : Math.floor(rand() * 3000),
      });
      rows.push(r);
      latest.set(id, r);
    }
  }
  // Append in shuffled order: a lower revision may land after a higher one.
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  for (let i = 0; i < rows.length; i += 50) assert.equal((await usageSink(rows.slice(i, i + 50))).accepted, Math.min(50, rows.length - i));
  const project = seeded.project_id;
  const keyOf = (r, dims) => JSON.stringify(dims.map((d) => ({ task: r.task_id, project, provider: r.provider, model: r.model, day: new Date(r.ts).toISOString().slice(0, 10), source: r.source, component: r.component })[d]));
  const combos = [[], ...GROUP_DIMENSIONS.map((d) => [d]), ["task", "provider", "model", "day"]];
  let checked = 0;
  for (const group_by of combos) {
    const result = await store.query("usage.query", { group_by, ...window, filter: { component: "agent_launch" } });
    const expected = new Map();
    for (const r of latest.values()) {
      const k = keyOf(r, group_by);
      const e = expected.get(k) ?? { estimated: 0, output: null, runs: new Set() };
      e.estimated += r.estimated_input_tokens;
      if (r.actual_output_tokens !== null) e.output = (e.output ?? 0) + r.actual_output_tokens;
      e.runs.add(r.run_id);
      expected.set(k, e);
    }
    assert.equal(result.rows.length, expected.size, `rows for ${group_by}`);
    for (const got of result.rows) {
      const e = expected.get(JSON.stringify(group_by.map((d) => got.key[d])));
      assert.ok(e, `unexpected group ${JSON.stringify(got.key)}`);
      assert.equal(got.estimated_input_tokens, e.estimated);
      assert.equal(got.reported_output_tokens, e.output);
      assert.equal(got.runs, e.runs.size);
      checked += 1;
    }
    assert.match(result.data_quality.join("\n"), /superseded revisions were excluded/);
  }
  console.log(`# M10-C9 corrections: fixtures=100 revisions=${rows.length} aggregates=${combos.length} groups_checked=${checked} mismatches=0`);
});

test("M10-C10: aggregates per task, provider, model, and day are queryable, and 100% of rows are labeled", async () => {
  const window = { from: Date.parse("2026-12-01T00:00:00.000Z"), to: Date.parse("2026-12-08T00:00:00.000Z") };
  let rows = 0;
  for (const d of ["task", "provider", "model", "day", "project"]) {
    const result = await store.query("usage.query", { group_by: [d], ...window });
    assert.ok(result.rows.length > 0, d);
    for (const r of result.rows) {
      assert.equal(r.estimate_method, "chars/4");
      assert.ok(Number.isInteger(r.estimated_input_tokens));
      assert.ok(r.estimated_only_runs <= r.runs);
      assert.deepEqual(Object.keys(r.key), [d]);
      rows += 1;
    }
    assert.match(result.data_quality[0], /chars\/4 estimates, never provider counts/);
  }
  console.log(`# M10-C10 aggregates: dimensions=task,provider,model,day,project rows=${rows} labeled=${rows}/${rows}`);
  await assert.rejects(store.query("usage.query", { group_by: ["week"], ...window }), (e) => e.code === "E_INVALID_ARGUMENT");
});

test("status.feedback: a mark stores what was shown, every arm, the session generation, and the newest observation", async () => {
  const agent = seeded.tasks[0].agents[0];
  const obsId = randomUUID();
  await store.sql(
    "INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, 'hook', ?, NULL, ?)",
    obsId,
    agent.agent_id,
    Date.parse("2026-11-18T20:00:05.000Z"),
    JSON.stringify({ session_id: agent.session_id, runtime_epoch: 1, channel: "codex:hook:Stop" }),
  );
  const shown = view("running");
  const input = (over) => ({ id: randomUUID(), ts: Date.now(), agent_id: agent.agent_id, surface: "header", verdict: "wrong", correct: "waiting_input", note: "it was waiting for me", shown_arm: "control", shown_view: shown, arms: { control: shown, "transcript-first": view("waiting_input") }, provider_version: "0.63.0", ...over });
  const recorded = await store.apply("status.feedback.append", input());
  assert.deepEqual(recorded, { feedback_id: recorded.feedback_id, task_id: seeded.tasks[0].task_id, session_id: agent.session_id, runtime_epoch: 1, observation_cursor: obsId });
  await store.apply("status.feedback.append", input({ verdict: "right", correct: null, note: null, surface: "sidebar" }));
  const rows = await store.all("SELECT * FROM status_feedback WHERE agent_id = ? ORDER BY ts", agent.agent_id);
  assert.equal(rows.length, 2);
  assert.deepEqual(JSON.parse(rows[0].shown_view_json), shown);
  assert.deepEqual(Object.keys(JSON.parse(rows[0].arms_json)), ["control", "transcript-first"]);
  assert.equal(rows[0].provider, "codex");
  await assert.rejects(store.apply("status.feedback.append", input({ agent_id: randomUUID() })), (e) => e.code === "E_NOT_FOUND");
  await assert.rejects(store.apply("status.feedback.append", input({ shown_view: { state: "running" } })), (e) => e.code === "E_INVALID_ARGUMENT");
  await assert.rejects(store.apply("status.feedback.append", input({ arms: { a: shown, b: shown, c: shown, d: shown, e: shown } })), (e) => e.code === "E_INVALID_ARGUMENT");
  await assert.rejects(store.apply("status.feedback.append", input({ verdict: "right", correct: "sleeping" })), /CHECK/);
  await assert.rejects(store.apply("status.feedback.append", input({ note: "n".repeat(281) })), /CHECK/);
  await assert.rejects(store.sql("DELETE FROM status_feedback"), /append-only/);
  await assert.rejects(store.sql("UPDATE status_feedback SET note = NULL"), /append-only/);
});

test("status_samples: one sample per tuple change, carrying every arm; refresh-only updates write nothing", async () => {
  const agent = seeded.tasks[0].agents[1];
  let n = 0;
  const sampler = new StatusSampler(() => `sample-${(n += 1)}`);
  const session = { session_id: agent.session_id, runtime_epoch: 1 };
  const queue = new TelemetryQueue(validateSampleRow, (rows) => store.apply("status.samples.append_batch", { rows }), { batchMs: 1 });
  const steps = [
    { control: view("running"), "adaptive-expiry": view("running") },
    { control: view("running", { confirmed_at: "2026-11-18T20:01:00.000Z" }), "adaptive-expiry": view("running", { confirmed_at: "2026-11-18T20:01:00.000Z" }) },
    { control: view("running"), "adaptive-expiry": view("running", { stale: true, activity: "unknown" }) },
    { control: view("waiting_input"), "adaptive-expiry": view("waiting_input") },
  ];
  steps.forEach((arms, i) => {
    const sample = sampler.observe(agent.agent_id, session, arms, Date.parse("2026-11-18T20:00:00.000Z") + i * 1000);
    if (sample) queue.record(sample);
  });
  queue.record({ id: "sample-x", ts: 1, agent_id: randomUUID(), session_id: null, runtime_epoch: null, arms_json: JSON.stringify({ control: { state: "running", source: "hook", activity: "known", stale: false, corroboration: "not_required" } }) });
  queue.record({ id: "sample-y", ts: 1, agent_id: agent.agent_id, session_id: null, runtime_epoch: null, arms_json: JSON.stringify({ control: { state: "running", text: "terminal output" } }) });
  await queue.close();
  const rows = await store.all("SELECT * FROM status_samples WHERE agent_id = ? ORDER BY ts", agent.agent_id);
  assert.equal(rows.length, 3, "the confirmed_at-only refresh wrote nothing");
  assert.deepEqual(JSON.parse(rows[1].arms_json)["adaptive-expiry"], { state: "running", source: "hook", activity: "unknown", stale: true, corroboration: "not_required" });
  assert.equal(queue.counters.rejected, 1, "the unknown agent's sample was dropped alone");
  assert.equal(queue.counters.invalid, 1, "a sample that is not five-field tuples never queues");
  await assert.rejects(store.sql("UPDATE status_samples SET ts = 0"), /append-only/);
  await assert.rejects(store.sql("DELETE FROM status_samples"), /append-only/);
});

test("status_expiry_estimates: S2's daily p95 per provider and source, gaps never span runtime generations", async () => {
  const agent = seeded.tasks[1].agents[0];
  const t0 = Date.parse("2026-11-17T00:00:00.000Z");
  const insert = (source, at, epoch) =>
    store.sql(
      "INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, ?, ?, NULL, ?)",
      randomUUID(),
      agent.agent_id,
      source,
      at,
      JSON.stringify({ session_id: agent.session_id, runtime_epoch: epoch, channel: "x" }),
    );
  // 20 hook gaps of 1 s to 20 s in epoch 1; then one hour later, epoch 2 starts (no 1-hour gap).
  let at = t0;
  await insert("hook", at, 1);
  for (let g = 1; g <= 20; g += 1) await insert("hook", (at += g * 1000), 1);
  await insert("hook", (at += 3_600_000), 2);
  await insert("hook", (at += 5000), 2);
  await insert("transcript", t0, 1);
  await insert("transcript", t0 + 30_000, 1);
  const now = t0 + 2 * 86_400_000;
  const estimates = await store.apply("status.expiry_estimates.compute", { now });
  const hook = estimates.find((e) => e.provider === "codex" && e.source === "hook");
  assert.deepEqual(hook, { provider: "codex", source: "hook", p95_s: 19, sample_count: 21, computed_at: now, window_from: now - 7 * 86_400_000 });
  assert.deepEqual(estimates.find((e) => e.source === "transcript"), { provider: "codex", source: "transcript", p95_s: 30, sample_count: 1, computed_at: now, window_from: now - 7 * 86_400_000 });
  await store.apply("status.expiry_estimates.compute", { now: now + 86_400_000 });
  const latest = await store.query("status.expiry_estimates.latest");
  assert.ok(latest.every((e) => e.computed_at === now + 86_400_000));
  await assert.rejects(store.sql("UPDATE status_expiry_estimates SET p95_s = 0"), /append-only/);
  // The adaptive arm: control until 200 gaps, then the p95 clamped to 60-900 s.
  assert.equal(adaptiveExpirySeconds(hook, 120), 120);
  assert.equal(adaptiveExpirySeconds({ p95_s: 19, sample_count: 200 }, 120), 60);
  assert.equal(adaptiveExpirySeconds({ p95_s: 400, sample_count: 5000 }, 120), 400);
  assert.equal(adaptiveExpirySeconds({ p95_s: 4000, sample_count: 5000 }, 120), 900);
  assert.equal(adaptiveExpirySeconds(null, 300), 300);
});

test("the B4 trace suite checks usage_events once it exists, and the usage rows written here trace to their tasks", async () => {
  const report = await store.query("trace.task_ids");
  assert.ok(!report.absentTables.includes("usage_events"));
  assert.ok(report.classes.token.checked > 0);
  assert.equal(report.classes.token.failures.length, 0, JSON.stringify(report.classes.token.failures.slice(0, 3)));
});
