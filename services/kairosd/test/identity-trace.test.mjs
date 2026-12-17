// M8-C3: B4 trace (KAI-034, outline 1.3 gate). Over a fixture of 3 tasks, 6 agents, 10 sessions,
// 2 resumes, 1 failed launch, 1 terminate, 1 host_unresponsive record, the observations
// those sessions report, and the usage rows they produce, 0 records from M8 section 3.5 fail
// to resolve to exactly one task_id; host-scoped
// attention is counted apart and 100% has task_id IS NULL. The suite re-runs at the 1.11 gate.
//
// Observations and usage use their shipped real tables and row builders. Completions and
// attention use the reviewed schema added by pending migrations, numbered at integration.
// No stand-in duplicates a table that now exists. The shipped/pending union is checked below.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { evaluateCompletion, makeObservation, observationRow } from "@kairos/domain";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";

const schema = migrationsWithPending();
// A workspace root holding one validation artifact for the fixture's completion.
const artifacts = mkdtempSync(join(tmpdir(), "kairos-trace-artifacts-"));
writeFileSync(join(artifacts, "result.txt"), "tests passed\n");

let store;
before(async () => {
  store = await openIdentityStore({ migrationsDir: schema.dir });
});
after(async () => {
  await store?.close();
  schema.cleanup();
  rmSync(artifacts, { recursive: true, force: true });
});

const runtimeOf = async (s) => (await store.query("session.get", { session_id: s.session_id })).runtime_id;
let usageN = 0;
async function usage(task_id, run_id) {
  usageN += 1;
  await store.sql(
    "INSERT INTO usage_events (id, revision, ts, source, component, provider, model, task_id, run_id, characters, estimated_input_tokens, estimate_method) VALUES (?, 1, ?, 'adapter', 'prompt', 'codex', 'gpt', ?, ?, 400, 100, 'chars/4')",
    `usage-${usageN}`,
    Date.now(),
    task_id,
    run_id,
  );
}
async function attention(row) {
  const seq = (await store.all("SELECT max(seq) AS s FROM events"))[0].s;
  const r = { agent_id: null, task_id: null, session_id: null, runtime_id: null, ...row };
  await store.sql(
    `INSERT INTO attention (id, scope, agent_id, task_id, session_id, runtime_id, kind, reason, dedupe_key, summary, source, channel, raised_at, status_event_seq, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fixture', 'kairosd', 'runtime', 1, ?, 1)`,
    r.id, r.scope, r.agent_id, r.task_id, r.session_id, r.runtime_id, r.kind, r.reason ?? null, r.dedupe_key, seq,
  );
}

let clock = 1_800_000_000_000;
/** An M8 section 8.1 observation reported from session_id at its current epoch, stored as `agent_id`'s. */
async function observe(agent_id, session_id, input = {}) {
  const [row] = await store.all("SELECT epoch FROM sessions WHERE id = ?", session_id);
  clock += 1_000;
  const obs = makeObservation({ session_id, runtime_epoch: row?.epoch ?? 1, source: "process", channel: "pty:spawn", observed_at: clock, state: "running", ...input });
  const r = observationRow(uuidv7(clock), agent_id, obs);
  await store.sql(
    "INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
    r.id, r.agent_id, r.source, r.observed_at, r.expires_at, r.payload_json,
  );
  return r.id;
}

/** Drives a session to running and records its process observation and usage. */
async function ran(s, task_id) {
  await toRunning(store, s);
  await observe(s.agent_id, s.session_id);
  await usage(task_id, await runtimeOf(s));
}

test("M8-C3: the B4 fixture resolves every record to exactly one task_id", async () => {
  const a = await seed(store, { tasks: 2, name: "A" });
  const b = await seed(store, { tasks: 1, name: "B" });
  const tasks = [...a.tasks, ...b.tasks];
  const s = [];
  for (const t of tasks) {
    for (let i = 0; i < 2; i += 1) s.push({ ...(await store.run("session.create", { task_id: t.task_id, agent_id: null, provider: "codex" })), task: t.task_id });
  }
  const relaunch = async (from) => ({ ...(await store.run("session.create", { task_id: from.task, agent_id: from.agent_id, provider: "codex" })), task: from.task });

  // S1 exits on its own (sleeping); its agent relaunches as S7.
  await ran(s[0], s[0].task);
  await trigger(store, s[0], { kind: "exit", reason: "exited" });
  s.push(await relaunch(s[0]));
  await ran(s[6], s[6].task);
  // S2 exits and is resumed (resume 1).
  await store.apply("agent.bind_provider_identity", { agent_id: s[1].agent_id, provider_session_id: "thread-s2" });
  await ran(s[1], s[1].task);
  await trigger(store, s[1], { kind: "exit", reason: "exited" });
  const r1 = await store.run("session.resume", { session_id: s[1].session_id, resume: "supported" });
  await trigger(store, r1, { kind: "host_running" });
  await observe(s[1].agent_id, s[1].session_id, { source: "transcript", channel: "codex:rollout", state: "waiting_input", provider_state: "task_complete", ends: "turn" });
  await usage(s[1].task, r1.runtime_id);
  // S3 dies by signal; its agent relaunches as S8.
  await ran(s[2], s[2].task);
  await trigger(store, s[2], { kind: "exit", reason: "killed" });
  s.push(await relaunch(s[2]));
  await ran(s[7], s[7].task);
  // S4 loses its host (runtime_fault) and is resumed (resume 2).
  await store.apply("agent.bind_provider_identity", { agent_id: s[3].agent_id, provider_session_id: "thread-s4" });
  await ran(s[3], s[3].task);
  // The host_lost transition raises its runtime_lost record in the same transaction (M20 section 5).
  await trigger(store, s[3], { kind: "host_lost" });
  const r2 = await store.run("session.resume", { session_id: s[3].session_id, resume: "supported" });
  await trigger(store, r2, { kind: "host_running" });
  await observe(s[3].agent_id, s[3].session_id, { source: "transcript", channel: "codex:rollout", state: "waiting_input", provider_state: "task_complete", ends: "turn" });
  await usage(s[3].task, r2.runtime_id);
  // S5 is terminated (cancelled); its agent relaunches as S9.
  await ran(s[4], s[4].task);
  await trigger(store, s[4], { kind: "terminate_requested" });
  assert.equal((await trigger(store, s[4], { kind: "exit", reason: "terminated" })).state, "cancelled");
  s.push(await relaunch(s[4]));
  await ran(s[8], s[8].task);
  // S6's launch is refused before any spawn (failed, launch_failed attention); its agent relaunches as S10.
  assert.equal((await trigger(store, s[5], { kind: "launch_refused" }, { remediation: "the workspace could not be provisioned" })).state, "failed");
  s.push(await relaunch(s[5]));
  await ran(s[9], s[9].task);
  // S9 completes with evidence: one completion record and its completed attention (M8 section 9).
  const completionReport = { claimed_outcome: "all tests pass", validation_artifacts: [{ path: "result.txt" }], remaining_risks: [] };
  const done = await store.run("agent.report_completion", {
    session_id: s[8].session_id,
    runtime_epoch: s[8].runtime_epoch,
    ...completionReport,
    evaluation: evaluateCompletion(completionReport, { workspace: artifacts, task: null }),
  });
  assert.equal(done.verified, true);
  // One host_unresponsive record, and one benchmark usage row that is not an agent token record.
  await store.apply("attention.raise_fault", { reason: "host_unresponsive" });
  await usage(null, null);

  // M5-C6: the shipped table refuses an observation from an unknown agent, and nothing is stored.
  const observationsBefore = (await store.all("SELECT count(*) AS n FROM observations"))[0].n;
  await assert.rejects(observe("00000000-0000-7000-8000-0000000000aa", s[0].session_id), /FOREIGN KEY/);
  assert.equal((await store.all("SELECT count(*) AS n FROM observations"))[0].n, observationsBefore);

  const counts = (await store.all("SELECT (SELECT count(*) FROM tasks) AS tasks, (SELECT count(*) FROM agents) AS agents, (SELECT count(*) FROM sessions) AS sessions, (SELECT count(*) FROM events WHERE type = 'runtime.started' AND json_extract(payload_json, '$.resumed_from_epoch') IS NOT NULL) AS resumes, (SELECT count(*) FROM observations) AS observations, (SELECT count(DISTINCT agent_id) FROM observations) AS observing_agents"))[0];
  assert.deepEqual(counts, { tasks: 3, agents: 6, sessions: 10, resumes: 2, observations: 11, observing_agents: 6 });

  // KAI-115 (M7, migrations 0016 and 0018): library resources belong to a project; their origin task,
  // when set, is of that project. One names its task's linked workspace, one supersedes an earlier
  // version of the same name, and one is project-wide with no origin.
  const projectOf = async (taskId) => (await store.all("SELECT project_id FROM tasks WHERE id = ?", taskId))[0].project_id;
  const artifact = async (id, task, workspace = null, supersedes = null, project = null) => store.sql(
    "INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, created_at, supersedes) VALUES (?, ?, NULL, ?, ?, 'evidence', 'out.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'agent', 1, ?)",
    id, project ?? (await projectOf(task)), task, workspace, supersedes);
  const [linked] = await store.all("SELECT id, task_id FROM workspaces WHERE task_id = ? LIMIT 1", tasks[0].task_id);
  await artifact("art-1", tasks[0].task_id, linked.id);
  await artifact("art-2", tasks[0].task_id, null, "art-1");
  await artifact("art-3", null, null, null, await projectOf(tasks[2].task_id));

  const report = await store.query("trace.task_ids");
  const summary = Object.entries(report.classes).map(([k, v]) => `${k}=${v.checked}/${v.failures.length}`).join(" ");
  console.log(`# M8-C3 trace: checked=${report.totalChecked} failures=${report.totalFailures} [${summary}] host_scoped=${report.hostScoped.count} host_with_task_id=${report.hostScoped.withTaskId} not_agent_records=${report.notAgentRecords} absent=${report.absentTables.join(",")}`);
  assert.equal(report.totalFailures, 0, JSON.stringify(report.classes));
  assert.equal(report.classes.session.checked, 10);
  assert.equal(report.classes.workspace.checked, 6);
  assert.equal(report.classes.token.checked, 11);
  // runtime_lost (S4), launch_failed (S6), and completed (S9), all raised by their transitions.
  assert.equal(report.classes.attention.checked, 3);
  assert.equal(report.classes.completion.checked, 1);
  assert.equal(report.classes.observation.checked, 11);
  assert.equal(report.classes.artifact.checked, 3); // KAI-115: artifacts landed (migrations 0016, 0018)
  assert.deepEqual(report.absentTables, []);
  assert.deepEqual(report.hostScoped, { count: 1, withTaskId: 0 });
  assert.equal(report.notAgentRecords, 1);
  // The 2 resumed-away generations are no longer on any session row; their run_ids resolve
  // through their runtime.started events (section 3.5).
  assert.equal((await store.all("SELECT count(*) AS n FROM usage_events u WHERE run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions WHERE runtime_id = u.run_id)"))[0].n, 2);

  // Negative controls: the suite is not vacuous. Each injected record breaks one path.
  const [t1, t2] = [tasks[0].task_id, tasks[1].task_id];
  await usage(t2, await runtimeOf(s[6])); // a run of task 1 billed to task 2
  await usage(t1, "00000000-0000-7000-8000-00000000dead"); // a run that never existed
  await attention({ id: "att-bad", scope: "agent", agent_id: s[6].agent_id, task_id: t2, kind: "blocked", dedupe_key: "bad" });
  await attention({ id: "att-host-bad", scope: "host", task_id: t1, kind: "host_unresponsive", dedupe_key: "host:bad" });
  // A linked workspace of task 1 assigned to an agent of task 2.
  const stray = "00000000-0000-7000-8000-00000000beef";
  await store.sql("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, 'generic', 1, 1)", stray, t2);
  const ws = "00000000-0000-7000-8000-00000000cafe";
  await store.sql("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', 'm', '/stray', 'ready', 1, 1)", ws, a.repository_id, t1);
  await store.sql("INSERT INTO workspace_assignments VALUES (?, ?, 1)", stray, ws);
  // KAI-115: a resource of project B (task 3's) that names project A's workspace (task 1's).
  await artifact("art-bad", tasks[2].task_id, ws);
  // An observation stored as an agent of task 1 but reported from a session of task 2, and one
  // reported from a session that never existed. Both pass the table's foreign keys.
  assert.notEqual(s[2].task, s[6].task);
  const crossed = await observe(s[6].agent_id, s[2].session_id);
  const orphan = await observe(s[6].agent_id, "00000000-0000-7000-8000-00000000f00d", { runtime_epoch: 1 });
  // A completion by an agent of task 1 that names a session of task 2.
  await store.sql(
    `INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, observed_json, verified, review_state, created_at, updated_at)
     VALUES ('comp-bad', ?, ?, 'r', 'claimed', '[]', '[]', '{}', 0, 'unreviewed', 1, 1)`,
    s[6].agent_id,
    s[2].session_id,
  );
  const bad = await store.query("trace.task_ids");
  const reasons = Object.values(bad.classes).flatMap((c) => c.failures.map((f) => f.reason)).sort();
  console.log(`# M8-C3 negative controls: injected=9 caught=${bad.totalFailures + bad.hostScoped.withTaskId}`);
  assert.deepEqual(reasons, [
    "an assigned agent belongs to another task",
    "run_id belongs to another task",
    "run_id resolves to no runtime generation",
    "session_id belongs to another task",
    "session_id belongs to another task",
    "session_id resolves to no session",
    "task_id disagrees with the agent's task",
    "the workspace belongs to another project",
  ]);
  assert.equal(bad.classes.completion.failures.length, 1);
  assert.deepEqual(bad.classes.observation.failures.map((f) => f.id).sort(), [crossed, orphan].sort());
  assert.equal(bad.classes.observation.checked, 13);
  assert.equal(bad.hostScoped.withTaskId, 1);
});

test("M8-C3: on the schema this change ships, the suite checks what exists and lists what arrives later", async () => {
  // The shipped migrations plus migrations/kairos-pending, which KAI-021 numbers at merge.
  const plain = await openIdentityStore();
  try {
    const { task } = await seed(plain);
    await plain.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
    const report = await plain.query("trace.task_ids");
    assert.equal(report.totalFailures, 0);
    // observations shipped at migration 0003 (outline 1.6); completions and attention ship with
    // outline 1.9 (KAI-042). The suite checks all three (empty here).
    assert.deepEqual(report.absentTables.sort(), []); // KAI-115: artifacts landed (migration 0016)
    assert.equal(report.classes.artifact.checked, 0);
    assert.equal(report.classes.completion.checked, 0);
    assert.equal(report.classes.attention.checked, 0);
    assert.equal(report.classes.observation.checked, 0);
    assert.equal(report.classes.token.checked, 0);
    assert.deepEqual([report.classes.session.checked, report.classes.workspace.checked], [1, 1]);
  } finally {
    await plain.close();
  }
});
