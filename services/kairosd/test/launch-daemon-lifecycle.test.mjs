// NEW integration seam, not an initial identity-discovery proof. The provider conversation is
// explicitly seeded through the existing internal writer while the coordinator is stopped.
// Real KSP clients, coordinator restarts, transparent fault link and reviewed Rust host follow.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { socketPath } from "./helpers.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const inspect = (pid, descriptor) => spawnSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"], { encoding: "utf8" }).stdout;
const argsOf = (pid) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout.trim().split(/\s+/);
async function stopOwned(pid, verify) {
  if (!pid || !alive(pid)) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    verify();
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const end = performance.now() + 3_000;
    while (alive(pid) && performance.now() < end) await sleep(20);
    if (!alive(pid)) return;
  }
  assert.fail("owned lifecycle fixture process survived cleanup");
}

test("same-daemon durable terminate/reconnect and explicitly seeded conversation resume survive coordinator restart", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  const reviewedNative = realpathSync(process.env.KAIROS_PTY_BIN);
  const node = realpathSync(process.execPath);
  const files = scratch("kairos-daemon-lifecycle-");
  const repo = makeRepo(files.dir);
  const support = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "lc-"));
  const schema = migrationsWithPending();
  const statsPath = join(support, "proxy.json");
  const controlPath = join(support, "proxy-control.json");
  const wrapper = join(files.dir, "native-proxy.mjs");
  const provider = join(files.dir, "scripted-provider");
  const home = join(files.dir, "provider-home");
  mkdirSync(home);
  const clients = [];
  const allClients = [];
  const traces = [];
  let daemon;
  let store;
  let proxyPid;
  let instances = 0;
  let diagnostics = {};
  const stats = () => existsSync(statsPath) ? JSON.parse(readFileSync(statsPath, "utf8")) : null;
  const waitFor = async (predicate) => { while (!await predicate()) await sleep(20, undefined, { signal: t.signal }); };
  const stopDaemon = async () => {
    for (const client of clients.splice(0)) client.close();
    if (daemon) { daemon.stop(); await daemon.stopped; daemon = null; }
  };
  t.after(async () => {
    await stopDaemon();
    await store?.close({ keep: true });
    store = null;
    const final = stats();
    proxyPid ??= final?.proxy_pid;
    await stopOwned(proxyPid, () => {
      assert.ok(inspect(proxyPid, "txt").split("\n").includes(`n${node}`));
      const args = argsOf(proxyPid);
      assert.ok(args.includes(wrapper), "proxy executable identity changed");
      assert.equal(args[args.indexOf("--endpoint") + 1], join(support, "run", "pty.sock"));
    });
    const nativePid = final?.native_pid;
    await stopOwned(nativePid, () => {
      assert.ok(inspect(nativePid, "txt").split("\n").includes(`n${reviewedNative}`));
      const args = argsOf(nativePid);
      assert.equal(args[args.indexOf("--endpoint") + 1], `${join(support, "run", "pty.sock")}.native`);
    });
    for (const pid of final?.provider_pids ?? []) await stopOwned(pid, () => {
      assert.ok(inspect(pid, "txt").split("\n").includes(`n${node}`));
      const cwd = inspect(pid, "cwd").split("\n").find((line) => line.startsWith("n"))?.slice(1);
      assert.ok(cwd?.startsWith(`${realpathSync(files.dir)}/`), "provider worktree identity changed");
    });
    const providers = final?.provider_pids ?? [];
    assert.ok(!proxyPid || !alive(proxyPid));
    assert.ok(!nativePid || !alive(nativePid));
    assert.ok(providers.every((pid) => !alive(pid)));
    diagnostics = { ...diagnostics, cleanup: { proxy_pid: proxyPid ?? null, native_pid: nativePid ?? null, provider_pids: providers,
      unique_endpoint: join(support, "run", "pty.sock"), proxy_absent: true, native_absent: true, providers_absent: true } };
    t.diagnostic(JSON.stringify(diagnostics));
    const evidence = process.env.KAIROS_LIFECYCLE_EVIDENCE_DIR;
    if (evidence) writeFileSync(join(evidence, `same-daemon-${Date.now()}.json`), JSON.stringify(diagnostics, null, 2), { mode: 0o600 });
    schema.cleanup(); files.cleanup(); rmSync(support, { recursive: true, force: true });
  });
  writeFileSync(controlPath, JSON.stringify({ release: null }), { mode: 0o600 });
  writeFileSync(wrapper, `#!${node}\nimport { runProxy } from ${JSON.stringify(new URL("./fixtures/launch-reconnect-proxy.mjs", import.meta.url).href)};\nawait runProxy(${JSON.stringify({ native: reviewedNative, control: controlPath, statsFile: statsPath })});\n`, { mode: 0o700 });
  writeFileSync(provider, `#!${node}
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
const resumed = process.argv[2] === 'resume' ? process.argv[3] : 'fresh';
console.log('LIFECYCLE:' + resumed + ':' + process.env.KAIROS_RUNTIME_EPOCH);
process.stdin.resume();
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  chmodSync(wrapper, 0o700); chmodSync(provider, 0o700);
  const openStore = () => openIdentityStore({ supportDir: support, migrationsDir: schema.dir, modules: [LAUNCH_HANDLER_MODULE] });
  store = await openStore();
  const project = await store.run("project.create", { name: "Seeded lifecycle seam" });
  const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "fixture", common_dir: repo.commonDir, primary_path: repo.primary } });
  const task = await store.run("task.create", { project_id: project.project_id, title: "Known conversation lifecycle" });
  await store.close({ keep: true }); store = null;
  const start = async () => {
    instances += 1;
    const instance = instances;
    daemon = await startDaemon({ support, supportOverridden: true, version: "lifecycle-test", strictKsp: true, hostBin: wrapper, migrationsDir: schema.dir,
      echo: (line) => { const row = JSON.parse(line); traces.push({ instance, event: row.event, mode: row.mode }); if (row.event === "host.start") proxyPid = row.pid; } });
  };
  const connect = async (role) => {
    const client = await ksp.KspClient.connect(socketPath(support), { strict: true });
    clients.push(client);
    allClients.push(client);
    const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role, capabilities: ["terminal.stream", "event.push"] });
    assert.equal(hello.ok, true);
    return client;
  };
  const request = async (client, type, body) => { const response = await client.request(type, body); assert.equal(response.ok, true, JSON.stringify(response.error)); return response.body; };
  const list = async (client) => (await request(client, "session.list", { task_id: task.task_id, limit: 100 })).sessions;
  const attach = (client, key) => request(client, "session.attach", { session_id: key.session_id, runtime_epoch: key.runtime_epoch, after_seq: null, view_id: "lifecycle-seam" });
  const saw = (client, key, text) => Buffer.concat(client.binaries.filter((b) => b.sessionId === key.session_id && b.runtimeEpoch === key.runtime_epoch && b.binType === ksp.BIN.output).map((b) => b.payload)).toString("utf8").includes(text);
  await start();
  let cli = await connect("cli");
  const create = { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex",
    provider_options: { binary: provider, codex_home: home, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] }, cols: 80, rows: 24 };
  const first = await request(cli, "session.create", create);
  assert.equal(first.receipt.replayed, false);
  await attach(cli, first);
  await waitFor(() => saw(cli, first, "LIFECYCLE:fresh:1"));
  const firstRuntime = stats().spawns[0];
  await waitFor(() => stats().provider_pids.length === 1);
  const firstPid = stats().provider_pids[0];
  assert.ok(alive(firstPid));
  await stopDaemon();
  // Seed the known identity only while no coordinator owns this support directory.
  // This intentionally does NOT claim hooks or the rollout discovered the conversation.
  store = await openStore();
  const conversation = uuidv7();
  assert.equal((await store.query("agent.get", { agent_id: first.agent_id })).provider_session_id, null);
  await store.run("agent.bind_provider_identity", { agent_id: first.agent_id, provider_session_id: conversation });
  const [createdReceipt] = await store.all("SELECT command_type, client_role FROM command_receipts WHERE command_id = ?", create.command_id);
  assert.deepEqual(createdReceipt, { command_type: "session.create", client_role: "cli" });
  const [original] = await store.all("SELECT runtime_id, workspace_id FROM sessions WHERE id = ?", first.session_id);
  await store.close({ keep: true }); store = null;
  await start();
  cli = await connect("cli");
  const adopted = (await list(cli)).find((r) => r.session_id === first.session_id && r.runtime_epoch === 1);
  assert.equal(adopted.state, "running");
  assert.equal(stats().spawns.length, 1, "restart adopts instead of spawning");
  const terminate = { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 1, grace_ms: 237 };
  const terminating = await request(cli, "session.terminate", terminate);
  assert.equal(terminating.state, "terminating");
  assert.equal(terminating.receipt.type, "session.terminate");
  assert.equal(terminating.receipt.replayed, false);
  await waitFor(() => stats().held_terminate !== null);
  assert.deepEqual(stats().held_terminate, { session_id: first.session_id, runtime_epoch: 1 });
  assert.equal(stats().forwarded_terminates, 0);
  assert.ok(alive(firstPid), "durable receipt returned while the original native process still lives");
  const pending = (await list(cli)).find((r) => r.session_id === first.session_id && r.runtime_epoch === 1);
  assert.equal(pending.state, "terminating", "committed state is visible before a host effect");
  const reconnectInstance = instances;
  writeFileSync(controlPath, JSON.stringify({ release: "disconnect" }), { mode: 0o600 });
  await waitFor(() => traces.some((r) => r.instance === reconnectInstance && r.event === "host.attached" && r.mode === "reconnect"));
  await waitFor(async () => (await list(cli)).some((r) => r.session_id === first.session_id && r.runtime_epoch === 1 && r.state === "exited"));
  await waitFor(async () => (await request(cli, "agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  assert.equal(instances, reconnectInstance, "transient recovery uses the same coordinator instance");
  assert.equal(stats().forwarded_terminates, 1);
  assert.equal(stats().spawns.length, 1);
  assert.deepEqual(await request(cli, "session.terminate", terminate), { ...terminating, receipt: { ...terminating.receipt, replayed: true } });
  const desktop = await connect("desktop");
  const resume = { command_id: uuidv7(), session_id: first.session_id };
  const resumed = await request(desktop, "session.resume", resume);
  assert.equal(resumed.session_id, first.session_id);
  assert.equal(resumed.runtime_epoch, 2);
  assert.equal(resumed.receipt.replayed, false);
  assert.equal(stats().spawns.length, 2);
  assert.equal(stats().spawns[1].resumed_conversation, conversation);
  assert.equal(stats().spawns[1].cwd, firstRuntime.cwd);
  await attach(cli, resumed);
  await waitFor(() => saw(cli, resumed, `LIFECYCLE:${conversation}:2`));
  assert.deepEqual(await request(cli, "session.resume", resume), { ...resumed, receipt: { ...resumed.receipt, replayed: true } });
  assert.equal(stats().spawns.length, 2);
  for (const client of clients) assert.deepEqual(client.violations, []);
  await stopDaemon();
  store = await openStore();
  const receipts = await store.all("SELECT command_id, command_type, client_role FROM command_receipts WHERE command_id IN (?, ?, ?)", create.command_id, terminate.command_id, resume.command_id);
  const roles = Object.fromEntries(receipts.map((r) => [r.command_id, r.client_role]));
  assert.equal(roles[create.command_id], "cli");
  assert.equal(roles[terminate.command_id], "cli");
  assert.equal(roles[resume.command_id], "desktop", "replay from CLI preserves the authenticated original role");
  const [current] = await store.all("SELECT runtime_id, epoch, agent_id, task_id, workspace_id FROM sessions WHERE id = ?", first.session_id);
  assert.equal(current.workspace_id, original.workspace_id);
  assert.notEqual(current.runtime_id, original.runtime_id);
  assert.equal(current.agent_id, first.agent_id);
  assert.equal(current.task_id, task.task_id);
  assert.equal(current.epoch, 2);
  const terminateEvents = await store.all("SELECT command_id, operation_id, payload_json FROM events WHERE type = 'session.terminate_requested' AND command_id = ?", terminate.command_id);
  assert.equal(terminateEvents.length, 1);
  assert.equal(terminateEvents[0].operation_id, null);
  assert.equal(JSON.parse(terminateEvents[0].payload_json).grace_ms, 237);
  const stateEvents = await store.all("SELECT payload_json FROM events WHERE type = 'session.state_changed' AND command_id = ?", terminate.command_id);
  assert.equal(stateEvents.filter((row) => JSON.parse(row.payload_json).terminating === true).length, 1, "durable terminating state and receipt share the same command transaction");
  assert.equal((await store.all("SELECT * FROM operations WHERE command_id = ?", terminate.command_id)).length, 0);
  assert.equal((await store.all("SELECT * FROM workspaces WHERE id = ?", current.workspace_id)).length, 1);
  assert.equal((await store.all("SELECT * FROM workspaces WHERE task_id = ?", task.task_id)).length, 1);
  assert.equal((await store.all("SELECT * FROM agents WHERE task_id = ?", task.task_id)).length, 1);
  assert.equal((await store.all("SELECT * FROM sessions WHERE agent_id = ?", first.agent_id)).length, 1);
  assert.equal(git(repo.primary, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 2);
  await store.close({ keep: true }); store = null;
  await start();
  cli = await connect("cli");
  assert.deepEqual(await request(cli, "session.resume", resume), { ...resumed, receipt: { ...resumed.receipt, replayed: true } });
  assert.deepEqual(await request(cli, "session.terminate", terminate), { ...terminating, receipt: { ...terminating.receipt, replayed: true } });
  assert.equal(stats().spawns.length, 2, "receipt replay after another restart never resumes");
  assert.equal(traces.filter((r) => r.event === "host.start").length, 1);
  for (const client of clients) assert.deepEqual(client.violations, []);
  const finalTerminate = { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 2, grace_ms: 237 };
  await request(cli, "session.terminate", finalTerminate);
  await waitFor(async () => (await list(cli)).some((r) => r.session_id === first.session_id && r.runtime_epoch === 2 && r.state === "exited"));
  await waitFor(async () => (await request(cli, "agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  assert.equal(stats().disconnects, 1);
  assert.equal(stats().forwarded_terminates, 2);
  assert.equal(traces.filter((r) => r.instance === reconnectInstance && r.event === "host.attached" && r.mode === "reconnect").length, 1);
  for (const client of allClients) assert.deepEqual(client.violations, []);
  diagnostics = { identity_proof: "explicitly seeded known conversation; initial discovery NOT tested", daemon_instances: instances,
    reconnects_in_same_instance: traces.filter((r) => r.instance === reconnectInstance && r.event === "host.attached" && r.mode === "reconnect").length,
    provider_spawns: stats().spawns.length, first_terminate_receipt_before_host_effect: true, first_terminate_native_effects: 1,
    authenticated_roles: { create: "cli", terminate: "cli", resume: "desktop" }, restart_receipt_replays: true, schema_violations: 0 };
});
