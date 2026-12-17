// Focused analytics contracts over real storage. This is not the native producer seam.
// The one actual daemon/native/provider workflow belongs to the launch owner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { makeObservation, observationRow } from "@kairos/domain";
import {
  StatusSampler, TELEMETRY_LIMITS, aggregateUsage, countedLaunchPromptEvent, countedScopedContextEvent,
  normalizeUsageEvent, parseUsageQuery, validateSampleRow,
} from "@kairos/analytics";
import { openAnalyticsStore, view } from "./helpers.mjs";

const envelope = () => ({ id: uuidv7(), ts: 1_800_000_000_000, task_id: uuidv7(), run_id: uuidv7(), provider: "generic", model: null });
const normalized = (event) => {
  const result = normalizeUsageEvent(event);
  assert.equal(result.ok, true);
  return result.row;
};

test("count-only builders preserve zero, unknown metadata and explicit partial prompt coverage", () => {
  const base = envelope();
  const launch = countedLaunchPromptEvent({ ...base, prompt_characters: 6 });
  const scoped = countedScopedContextEvent({ ...base, id: uuidv7(), scoped_context_characters: 0,
    context_metadata: "selector", x_tokens: 800, cap_tokens: 799, selected_facts: 0, excluded_facts: 0 });
  const legacy = countedScopedContextEvent({ ...base, id: uuidv7(), scoped_context_characters: 0,
    context_metadata: "legacy_unknown", x_tokens: null, cap_tokens: null, selected_facts: null, excluded_facts: null });
  assert.equal(normalized(launch).estimated_input_tokens, 2);
  assert.equal(normalized(scoped).characters, 0);
  assert.deepEqual(scoped.component_detail, { x_tokens: 800, cap_tokens: 799, selected_facts: 0, excluded_facts: 0, context_metadata: "selector" });
  assert.equal(legacy.component_detail.x_tokens, null);
  assert.equal(legacy.component_detail.selected_facts, null);
  assert.equal(launch.component_detail.prompt_coverage, "kairos_provided_only");
  assert.equal(launch.component_detail.whole_provider_prompt_characters, null);
  assert.equal(normalized(launch).actual_total_tokens, null);
  assert.throws(() => countedLaunchPromptEvent({ ...base, prompt_characters: -1 }), RangeError);
  assert.throws(() => countedScopedContextEvent({ ...base, scoped_context_characters: 1,
    context_metadata: "selector", x_tokens: null, cap_tokens: 799, selected_facts: 0, excluded_facts: 0 }), /metrics/);
  const query = parseUsageQuery({ group_by: ["task"], from: 0, to: 1_900_000_000_000 }).query;
  const aggregate = aggregateUsage([{ ...normalized(launch), project_id: null }], query);
  assert.match(aggregate.data_quality.join("\n"), /whole-provider\/system\/history prompt lengths are unknown/);
  assert.equal(aggregate.rows[0].reported_total_tokens, null);
});

test("sample validation prevents free text in tuple values and unknown batch fields", () => {
  const sampler = new StatusSampler(uuidv7);
  const sample = sampler.observe(uuidv7(), { session_id: uuidv7(), runtime_epoch: 1 }, { control: view() }, 1);
  assert.equal(validateSampleRow(sample).ok, true);
  assert.equal(validateSampleRow({ ...sample, prompt: "PRIVATE-CANARY" }).ok, false);
  for (const field of ["state", "source", "activity", "corroboration"]) {
    const tuple = JSON.parse(sample.arms_json);
    tuple.control[field] = "PRIVATE-CANARY";
    assert.equal(validateSampleRow({ ...sample, arms_json: JSON.stringify(tuple) }).ok, false);
  }
  for (const field of ["activity", "corroboration"]) {
    const tuple = JSON.parse(sample.arms_json);
    tuple.control[field] = [tuple.control[field]];
    assert.equal(validateSampleRow({ ...sample, arms_json: JSON.stringify(tuple) }).ok, false, "no tuple value coercion");
  }
});

test("generation-aware memory dedup does not suppress the first identical view of a new runtime", () => {
  const sampler = new StatusSampler(uuidv7);
  const agent = uuidv7();
  const session = { session_id: uuidv7(), runtime_epoch: 1, runtime_id: uuidv7() };
  assert.ok(sampler.observe(agent, session, { control: view() }, 1));
  assert.equal(sampler.observe(agent, session, { control: view("running", { confirmed_at: "2026-11-18T20:01:00.000Z" }) }, 2), null);
  assert.ok(sampler.observe(agent, { ...session, runtime_epoch: 2, runtime_id: uuidv7() }, { control: view() }, 3));
});

test("existing-capacity sampler eviction reoffers old tuples while the writer preserves dedup and A-B-A", async (t) => {
  const store = await openAnalyticsStore();
  t.after(() => store.close());
  const seed = await store.seed();
  const task = seed.tasks[0];
  const agent = task.agents[0];
  const generation = { task_id: task.task_id, agent_id: agent.agent_id, session_id: agent.session_id,
    runtime_id: agent.runtime_id, runtime_epoch: 1, provider: "codex" };
  const sampler = new StatusSampler(uuidv7);
  const offer = (state, ts) => {
    const row = sampler.observe(agent.agent_id, generation, { control: view(state) }, ts);
    assert.ok(row);
    return { ...row, generation };
  };
  const append = (row) => store.apply("status.samples.append_batch", { rows: [row] });
  assert.equal((await append(offer("running", 300))).accepted, 1);
  assert.equal(sampler.observe(agent.agent_id, generation, { control: view() }, 299), null);
  // Synthetic generations exercise only memory pressure, never a claimed runtime/storage seam.
  // Use the real configured capacity without a lower test-only threshold.
  for (let epoch = 2; epoch <= TELEMETRY_LIMITS.capacity + 1; epoch += 1) {
    assert.ok(sampler.observe(agent.agent_id, { ...generation, runtime_epoch: epoch, runtime_id: uuidv7() },
      { control: view() }, 200), "same tuple starts each distinct generation");
  }
  const reoffered = offer("running", 10);
  assert.equal((await append(reoffered)).duplicates, 1, "evicted generation defers duplicate suppression to the writer");
  assert.equal((await append(offer("waiting_input", 2))).accepted, 1);
  assert.equal((await append(offer("running", 1))).accepted, 1, "eviction never suppresses a genuine A-B-A change");
  assert.equal(sampler.observe(agent.agent_id, generation, { control: view() }, 0), null);
  const rows = await store.all("SELECT runtime_epoch, arms_json FROM status_samples WHERE agent_id = ? ORDER BY rowid", agent.agent_id);
  assert.deepEqual(rows.map((row) => row.runtime_epoch), [1, 1, 1]);
  assert.deepEqual(rows.map((row) => JSON.parse(row.arms_json).control.state), ["running", "waiting_input", "running"]);
});

test("real sample writer dedups restart tuples by insertion order, preserves A-B-A and historical runtime identity", async (t) => {
  const store = await openAnalyticsStore();
  t.after(() => store.close());
  const seed = await store.seed();
  const task = seed.tasks[0];
  const agent = task.agents[0];
  const ref = { task_id: task.task_id, agent_id: agent.agent_id, session_id: agent.session_id,
    runtime_id: agent.runtime_id, runtime_epoch: 1, provider: "codex" };
  const row = (state, ts, generation = ref) => {
    const sampler = new StatusSampler(uuidv7); // Deliberately restart memory on every offer.
    return { ...sampler.observe(generation.agent_id, generation, { control: view(state) }, ts), generation };
  };
  const append = (...rows) => store.apply("status.samples.append_batch", { rows });
  const a = row("running", 300);
  assert.equal((await append(a)).accepted, 1);
  assert.equal((await append(row("running", 10))).duplicates, 1);
  assert.equal((await append(row("waiting_input", 20))).accepted, 1);
  assert.equal((await append(a)).duplicates, 1, "same ID replay is not a new A after B");
  assert.equal((await append(row("running", 5))).accepted, 1, "fresh A after B remains a change despite source clock regression");
  const before = await store.all("SELECT arms_json FROM status_samples WHERE agent_id = ? ORDER BY rowid", agent.agent_id);
  assert.deepEqual(before.map((r) => JSON.parse(r.arms_json).control.state), ["running", "waiting_input", "running"]);
  // Preserve generation1 in exactly the durable history used by normal resume.
  await store.sql("INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, payload_json) VALUES ('session', ?, 'runtime.started', 1, 1, ?)",
    agent.session_id, JSON.stringify({ session_id: ref.session_id, agent_id: ref.agent_id, task_id: ref.task_id, runtime_id: ref.runtime_id, runtime_epoch: 1 }));
  const second = { ...ref, runtime_epoch: 2, runtime_id: uuidv7() };
  await store.sql("UPDATE sessions SET epoch = 2, runtime_id = ?, revision = revision + 1 WHERE id = ?", second.runtime_id, agent.session_id);
  assert.equal((await append(row("running", 4, second))).accepted, 1, "same tuple starts the new generation");
  assert.equal((await append(row("sleeping", 2, ref))).accepted, 1, "queued old generation is historical, not stale feedback");
  const bad = { ...ref, runtime_id: second.runtime_id };
  const rejected = await append(row("failed", 8, bad));
  assert.equal(rejected.accepted, 0);
  assert.equal(rejected.dropped.length, 1);
  const rows = await store.all("SELECT session_id, runtime_epoch, arms_json FROM status_samples WHERE agent_id = ? ORDER BY rowid", agent.agent_id);
  assert.deepEqual(rows.map((r) => r.runtime_epoch), [1, 1, 1, 2, 1]);
});

test("real feedback append validates one captured generation/cursor and refuses stale without rebinding", async (t) => {
  const store = await openAnalyticsStore();
  t.after(() => store.close());
  const seed = await store.seed();
  const task = seed.tasks[0];
  const agent = task.agents[0];
  const observedAt = Date.now();
  const record = observationRow(uuidv7(), agent.agent_id, makeObservation({ session_id: agent.session_id,
    runtime_epoch: 1, source: "process", channel: "kairosd:fixture", state: "running", observed_at: observedAt }));
  await store.sql("INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
    record.id, record.agent_id, record.source, record.observed_at, record.expires_at, record.payload_json);
  const capture = await store.apply("attention.capture_status", { agent_id: agent.agent_id });
  const stamp = ({ ref, session_revision, observation_cursor, input_stamp }) => ({ ref, session_revision, observation_cursor, input_stamp });
  const input = { id: uuidv7(), ts: observedAt, agent_id: agent.agent_id, surface: "header", verdict: "right", correct: null,
    note: null, shown_arm: "control", shown_view: view("waiting_input"), arms: { control: view("running") }, provider_version: null,
    capture: stamp(capture) };
  const result = await store.apply("status.feedback.append", input);
  assert.equal(result.observation_cursor, record.id);
  const [stored] = await store.all("SELECT * FROM status_feedback WHERE id = ?", result.feedback_id);
  assert.deepEqual(JSON.parse(stored.shown_view_json), input.shown_view);
  assert.deepEqual(JSON.parse(stored.arms_json), input.arms);
  assert.equal(stored.provider_version, null);
  await store.sql("UPDATE sessions SET revision = revision + 1 WHERE id = ?", agent.session_id);
  await assert.rejects(store.apply("status.feedback.append", { ...input, id: uuidv7() }), (e) => e.code === "E_BUSY");
  assert.equal((await store.all("SELECT count(*) AS n FROM status_feedback"))[0].n, 1);
  // An agent's old high epoch must not steal a newer relaunch's feedback association.
  const [oldRuntime, newSession, newRuntime] = await store.apply("test.mint", { n: 3 });
  await store.sql("UPDATE sessions SET epoch = 9, runtime_id = ? WHERE id = ?", oldRuntime, agent.session_id);
  const [old] = await store.all("SELECT * FROM sessions WHERE id = ?", agent.session_id);
  await store.sql("INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'running', ?, ?)",
    newSession, task.task_id, agent.agent_id, old.workspace_id, newRuntime, observedAt + 1, observedAt + 1);
  const fresh = await store.apply("attention.capture_status", { agent_id: agent.agent_id });
  assert.equal(fresh.ref.session_id, newSession);
  assert.equal(fresh.observation_cursor, null, "the new generation never borrows an old observation");
  await store.apply("status.feedback.append", { ...input, id: uuidv7(), capture: stamp(fresh) });
  const [last] = await store.all("SELECT session_id, runtime_epoch, observation_cursor FROM status_feedback ORDER BY rowid DESC LIMIT 1");
  assert.deepEqual(last, { session_id: newSession, runtime_epoch: 1, observation_cursor: null });
});
