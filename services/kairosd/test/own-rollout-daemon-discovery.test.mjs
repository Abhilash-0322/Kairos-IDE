// NEW, UNRUN: real daemon/KSP/native host, with a scripted provider writing its own rollout.
// No provider identity is seeded or supplied by the caller. No live Codex/model/network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { agentStatusInputs, UUID_V7_PATTERN, viewAt } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { statusPolicyFor } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { openReaderDatabase } from "../../../packages/storage/dist/open.js";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { socketPath } from "./helpers.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const birth = (pid) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).stdout.trim();
const inspect = (pid, descriptor) => spawnSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"], { encoding: "utf8" }).stdout;
const argsOf = (pid) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout.trim().split(/\s+/);
async function stopOwned(identity, verify) {
  if (!identity || !alive(identity.pid)) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    assert.ok(identity.started && birth(identity.pid) === identity.started, "fixture PID birth changed; do not signal");
    verify(identity.pid);
    const lastBirth = birth(identity.pid);
    if (lastBirth === "") return;
    assert.equal(lastBirth, identity.started, "fixture PID birth changed during verification; refuse signal");
    try { process.kill(identity.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const end = performance.now() + 3_000;
    while (alive(identity.pid) && performance.now() < end) await sleep(20);
    if (!alive(identity.pid)) return;
  }
  assert.fail("owned discovery fixture process survived cleanup");
}

test("native scripted own-rollout discovery binds automatically without status and enables session-ID-only resume", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  assert.ok(process.env.KAIROS_PTY_BIN, "reviewed native host is REQUIRED; no skip or fallback");
  const native = realpathSync(process.env.KAIROS_PTY_BIN);
  const node = realpathSync(process.execPath);
  const files = scratch("kairos-own-discovery-");
  const repo = makeRepo(files.dir);
  const support = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "oid-"));
  const schema = migrationsWithPending();
  const endpoint = join(support, "run", "pty.sock");
  const identityPath = join(support, "fixture-identities.json");
  const gate = join(support, "release-header");
  const provider = join(files.dir, "scripted-provider.mjs");
  const home = join(files.dir, "provider-home"); mkdirSync(home);
  const proofPath = (epoch) => join(support, `provider-${epoch}.json`);
  const providerProof = (epoch) => existsSync(proofPath(epoch)) ? JSON.parse(readFileSync(proofPath(epoch), "utf8")) : null;
  const clients = [];
  const providerIdentities = [];
  let nativeIdentity;
  let daemon;
  let store;
  let reader;
  let diagnostics = { completed: false, discovery: "automatic own rollout; no identity seeding", daemon_instances: 1 };
  const saveIdentities = () => writeFileSync(identityPath, JSON.stringify({ owner_test_pid: process.pid, endpoint,
    native: nativeIdentity ?? null, providers: providerIdentities, provider_script: provider }), { mode: 0o600 });
  saveIdentities();
  const waitFor = async (predicate) => { while (!await predicate()) await sleep(20, undefined, { signal: t.signal }); };
  const addProvider = (proof) => {
    assert.ok(alive(proof.pid));
    if (!providerIdentities.some((row) => row.pid === proof.pid)) {
      providerIdentities.push({ pid: proof.pid, started: birth(proof.pid), epoch: proof.epoch, cwd: proof.cwd, script: provider });
      saveIdentities();
    }
  };
  t.after(async () => {
    for (const client of clients) client.close();
    if (daemon) { daemon.stop(); await daemon.stopped; daemon = null; }
    reader?.close(); reader = null;
    await store?.close({ keep: true }); store = null;
    for (const epoch of [1, 2]) {
      const proof = providerProof(epoch);
      if (proof && alive(proof.pid)) addProvider(proof);
    }
    for (const identity of providerIdentities) await stopOwned(identity, (pid) => {
      assert.ok(inspect(pid, "txt").split("\n").includes(`n${node}`));
      assert.ok(argsOf(pid).includes(provider));
      assert.ok(inspect(pid, "cwd").split("\n").includes(`n${identity.cwd}`));
    });
    await stopOwned(nativeIdentity, (pid) => {
      assert.ok(inspect(pid, "txt").split("\n").includes(`n${native}`));
      const args = argsOf(pid);
      assert.equal(args[args.indexOf("--endpoint") + 1], endpoint);
    });
    assert.ok(!nativeIdentity || !alive(nativeIdentity.pid));
    assert.ok(providerIdentities.every((row) => !alive(row.pid)));
    diagnostics = { ...diagnostics, cleanup: { endpoint, native: nativeIdentity ?? null, providers: providerIdentities,
      native_absent: true, providers_absent: true } };
    t.diagnostic(JSON.stringify(diagnostics));
    const evidence = process.env.KAIROS_OWN_DISCOVERY_EVIDENCE_DIR;
    if (evidence) writeFileSync(join(evidence, `own-discovery-${Date.now()}.json`), JSON.stringify(diagnostics, null, 2), { mode: 0o600 });
    schema.cleanup(); files.cleanup(); rmSync(support, { recursive: true, force: true });
  });
  // The child creates its UUID and header. The parent releases only a constant file gate.
  // No command, internal writer or launch option provides the provider conversation identity.
  writeFileSync(provider, `#!${node}
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uuidv7 } from ${JSON.stringify(import.meta.resolve("@kairos/storage"))};
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
const cwd = realpathSync(process.cwd());
const home = realpathSync(process.env.CODEX_HOME);
if (process.env.PWD !== process.cwd() || !process.env.TERM) throw new Error('required native environment missing');
const epoch = Number(process.env.KAIROS_RUNTIME_EPOCH);
const at = process.argv.indexOf('resume');
const resumed = at < 0 ? null : process.argv[at + 1];
const path = join(${JSON.stringify(support)}, 'provider-' + epoch + '.json');
const save = (row) => { writeFileSync(path + '.tmp', JSON.stringify(row), { mode: 0o600 }); renameSync(path + '.tmp', path); };
const base = { pid: process.pid, epoch, cwd, home };
process.stdin.resume();
setInterval(() => {}, 1000);
if (resumed === null) {
  save({ ...base, phase: 'waiting' });
  const interval = setInterval(() => {
    if (!existsSync(${JSON.stringify(gate)})) return;
    clearInterval(interval);
    const now = new Date(); const id = uuidv7();
    const date = [String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')];
    const dir = join(home, 'sessions', ...date); mkdirSync(dir, { recursive: true });
    const rollout = join(dir, 'rollout-' + date.join('-') + 'T00-00-00-' + id + '.jsonl');
    writeFileSync(rollout, JSON.stringify({ type: 'session_meta', timestamp: now.toISOString(), payload: { id, cwd } }) + '\\n', { flag: 'wx', mode: 0o600 });
    save({ ...base, phase: 'written', thread_id: id, rollout_path: rollout, resumed_conversation: null });
    console.log('OWN_ROLLOUT_READY');
  }, 10);
} else {
  const previous = JSON.parse(readFileSync(${JSON.stringify(proofPath(1))}, 'utf8'));
  if (previous.thread_id !== resumed || previous.cwd !== cwd || previous.home !== home) throw new Error('resume did not consume the discovered conversation');
  const header = JSON.parse(readFileSync(previous.rollout_path, 'utf8').split('\\n')[0]);
  if (header.payload.id !== resumed || header.payload.cwd !== cwd) throw new Error('own conversation header changed');
  save({ ...base, phase: 'resumed', thread_id: resumed, rollout_path: previous.rollout_path, resumed_conversation: resumed });
  console.log('OWN_ROLLOUT_RESUMED');
}
`, { mode: 0o700 });
  store = await openIdentityStore({ supportDir: support, migrationsDir: schema.dir, modules: [LAUNCH_HANDLER_MODULE] });
  const project = await store.run("project.create", { name: "Automatic rollout discovery" });
  const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "fixture", common_dir: repo.commonDir, primary_path: repo.primary } });
  const task = await store.run("task.create", { project_id: project.project_id, title: "Discover the child's own conversation" });
  await store.close({ keep: true }); store = null;
  daemon = await startDaemon({ support, supportOverridden: true, version: "own-discovery-test", strictKsp: true,
    hostBin: native, migrationsDir: schema.dir, echo: (line) => {
      const row = JSON.parse(line);
      if (row.event === "host.start") { nativeIdentity = { pid: row.pid, started: birth(row.pid), executable: native, endpoint }; saveIdentities(); }
    } });
  const client = await ksp.KspClient.connect(socketPath(support), { strict: true }); clients.push(client);
  assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] })).ok, true);
  const request = async (type, body) => { const answer = await client.request(type, body); assert.equal(answer.ok, true, JSON.stringify(answer.error)); return answer.body; };
  const first = await request("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null,
    repository_id: repository.repository_id, provider: "codex", provider_options: { binary: provider, codex_home: home,
      argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] }, cols: 80, rows: 24 });
  assert.equal(first.receipt.replayed, false);
  await request("session.attach", { session_id: first.session_id, runtime_epoch: 1, after_seq: null, view_id: "own-discovery" });
  await waitFor(() => providerProof(1)?.phase === "waiting"); addProvider(providerProof(1));
  const beforeAgent = (await request("agent.get", { agent_id: first.agent_id })).agent;
  assert.equal(beforeAgent.provider_session_id, null, "identity must be unknown before the child writes a header");
  // Existing storage reader opens a read-only connection. No second writer or test-only handler
  // is added to the live daemon, and no identity command is sent during this workflow.
  reader = openReaderDatabase({ supportDir: support });
  const db = { get: (sql, ...params) => reader.prepare(sql).get(...params), all: (sql, ...params) => reader.prepare(sql).all(...params) };
  const original = db.get("SELECT * FROM sessions WHERE id = ?", first.session_id);
  const operation = db.get("SELECT recovery_payload FROM operations WHERE resource_id = ? AND kind = 'session.spawn'", first.session_id);
  const stored = JSON.parse(operation.recovery_payload).launch;
  assert.equal(stored.provider_home, realpathSync(home));
  assert.equal(stored.cwd, providerProof(1).cwd);
  assert.equal(stored.manifest_entry.identity.conversation_id_sources.state, "inferred");
  const policy = statusPolicyFor(stored.manifest_entry);
  const comparisonTime = Date.now();
  const sessionColumns = "id, agent_id, task_id, workspace_id, runtime_id, epoch, state, terminating, ended, exit_json, remediation, host_instance_id, created_at, updated_at, revision";
  const runtimeSnapshot = () => {
    const inputs = agentStatusInputs(db, first.agent_id);
    const tracker = { ...inputs.tracker }; delete tracker.observations;
    return { session: db.get(`SELECT ${sessionColumns} FROM sessions WHERE id = ?`, first.session_id), tracker,
      view: viewAt(inputs.tracker, comparisonTime, policy),
      events: db.all("SELECT * FROM events WHERE aggregate_id = ? ORDER BY seq", first.session_id) };
  };
  const beforeRuntime = runtimeSnapshot();
  assert.equal(beforeRuntime.session.state, "running");
  assert.equal(db.all("SELECT * FROM observations WHERE agent_id = ?", first.agent_id).length, 0);
  const eventCount = db.all("SELECT * FROM events ORDER BY seq").length;
  const lower = Date.now(); writeFileSync(gate, "release", { mode: 0o600 });
  await waitFor(() => providerProof(1)?.phase === "written");
  const written = providerProof(1);
  assert.match(written.thread_id, UUID_V7_PATTERN);
  assert.equal(written.cwd, original.cwd ?? stored.cwd); assert.equal(written.home, stored.provider_home);
  assert.ok(written.rollout_path.startsWith(join(written.home, "sessions") + "/"));
  assert.ok(basename(written.rollout_path).endsWith(`-${written.thread_id}.jsonl`));
  assert.deepEqual(readdirSync(dirname(written.rollout_path)), [basename(written.rollout_path)], "one unique own rollout exists");
  const header = JSON.parse(readFileSync(written.rollout_path, "utf8").split("\n")[0]);
  assert.deepEqual(header.payload, { id: written.thread_id, cwd: written.cwd });
  await waitFor(async () => (await request("agent.get", { agent_id: first.agent_id })).agent.provider_session_id === written.thread_id);
  const upper = Date.now();
  const afterAgent = (await request("agent.get", { agent_id: first.agent_id })).agent;
  const observations = db.all("SELECT * FROM observations WHERE agent_id = ?", first.agent_id);
  assert.equal(observations.length, 1);
  const [observation] = observations;
  assert.equal(observation.source, "transcript"); assert.match(observation.id, UUID_V7_PATTERN);
  assert.ok(observation.observed_at >= lower && observation.observed_at <= upper);
  assert.equal(observation.expires_at, observation.observed_at + policy.sources.transcript.expiry_seconds * 1000);
  assert.deepEqual(JSON.parse(observation.payload_json), { session_id: first.session_id, runtime_epoch: 1,
    channel: "codex:rollout:session_meta", received_at: observation.observed_at,
    state: null, provider_state: null, ends: null, activity: null, detail: { thread_id: written.thread_id } });
  assert.deepEqual(runtimeSnapshot(), beforeRuntime, "automatic identity evidence cannot change session revision/state/events, status or resolver watermark");
  assert.deepEqual(afterAgent.status, beforeAgent.status, "wire status remains process-derived");
  assert.equal(afterAgent.status.source, "process"); assert.equal(afterAgent.status.activity, "unknown");
  const added = db.all("SELECT * FROM events ORDER BY seq").slice(eventCount);
  assert.deepEqual(added.map((row) => row.type), ["agent.identity_bound"]);
  assert.equal(JSON.parse(added[0].payload_json).provider_session_id, written.thread_id);
  const list = async () => (await request("session.list", { task_id: task.task_id, limit: 100 })).sessions;
  await request("session.terminate", { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 1, grace_ms: 237 });
  await waitFor(async () => (await list()).some((row) => row.session_id === first.session_id && row.runtime_epoch === 1 && row.state === "exited"));
  await waitFor(async () => (await request("agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  await waitFor(() => !alive(written.pid));
  const resumeBody = { command_id: uuidv7(), session_id: first.session_id };
  const resumed = await request("session.resume", resumeBody);
  assert.equal(resumed.session_id, first.session_id); assert.equal(resumed.runtime_epoch, 2); assert.equal(resumed.receipt.replayed, false);
  await waitFor(() => providerProof(2)?.phase === "resumed"); const second = providerProof(2); addProvider(second);
  assert.equal(second.resumed_conversation, written.thread_id);
  assert.equal(second.cwd, written.cwd); assert.equal(second.home, written.home); assert.notEqual(second.pid, written.pid);
  const current = db.get("SELECT * FROM sessions WHERE id = ?", first.session_id);
  assert.equal(current.agent_id, first.agent_id); assert.equal(current.task_id, task.task_id);
  assert.equal(current.workspace_id, original.workspace_id); assert.notEqual(current.runtime_id, original.runtime_id); assert.equal(current.epoch, 2);
  assert.equal((await request("agent.get", { agent_id: first.agent_id })).agent.provider_session_id, written.thread_id);
  assert.deepEqual(await request("session.resume", resumeBody), { ...resumed, receipt: { ...resumed.receipt, replayed: true } });
  assert.deepEqual(db.all("SELECT * FROM observations WHERE agent_id = ?", first.agent_id), observations, "known-ID resume/replay adds no identity observation");
  assert.equal(db.all("SELECT * FROM events WHERE type = 'runtime.started' AND aggregate_id = ?", first.session_id).length, 2);
  assert.equal(db.all("SELECT * FROM events WHERE type = 'agent.identity_bound' AND aggregate_id = ?", first.agent_id).length, 1);
  assert.equal(db.all("SELECT * FROM agents WHERE task_id = ?", task.task_id).length, 1);
  assert.equal(db.all("SELECT * FROM sessions WHERE agent_id = ?", first.agent_id).length, 1);
  assert.equal(db.all("SELECT * FROM workspaces WHERE task_id = ?", task.task_id).length, 1);
  assert.equal(git(repo.primary, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 2);
  await request("session.terminate", { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 2, grace_ms: 237 });
  await waitFor(() => !alive(second.pid));
  await waitFor(async () => (await request("agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  assert.deepEqual(client.violations, []);
  assert.ok(nativeIdentity && alive(nativeIdentity.pid), "one real native host executed both provider generations");
  diagnostics = { ...diagnostics, completed: true, native_child_executed: true, provider_generations: 2,
    initial_identity_null: true, identity_seeded: false, automatic_bound_thread: written.thread_id,
    identity_observations: 1, identity_bound_events: 1, status_unchanged_on_bind: true,
    session_id_only_resume_consumed_discovered_id: true, resume_replay_without_spawn: true, schema_violations: 0 };
});
