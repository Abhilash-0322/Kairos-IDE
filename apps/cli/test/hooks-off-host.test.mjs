// KAI-240 end to end: a real in-process kairosd and PTY host launch a scripted Codex under a folder the
// group can change, as Ubuntu sets up ~/.local/share. `kairos agent get` and `kairos agent message` (the
// real CLI) name the folder and the command at once. After that command and a restart of the agent the
// notice is gone and a message arrives. No model or network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { EXIT, run } from "@kairos/cli";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../../../services/kairosd/dist/launch/runtime.js";
import { openIdentityStore } from "../../../services/kairosd/test/identity-helpers.mjs";
import { migrationsWithPending } from "../../../services/kairosd/test/migrations-pending.mjs";
import { socketPath } from "../../../services/kairosd/test/helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

async function until(what, read, ms = 15_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

test("an agent under a group-writable folder: the CLI says so at once, and the named command fixes it", { timeout: 90_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon;
  let client;
  let hostPid = null;
  const files = scratch("kairos-hooks-off-daemon-");
  t.after(files.cleanup);
  t.after(async () => {
    client?.close();
    if (daemon) { daemon.stop(); await daemon.stopped; }
    // This test's own host, named by its kairosd's host.start; its agents end with it.
    const alive = () => { try { process.kill(hostPid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };
    for (const signal of hostPid === null ? [] : ["SIGTERM", "SIGKILL"]) {
      if (!alive()) return;
      process.kill(hostPid, signal);
      await until("the host to exit", () => !alive(), 10_000).catch((error) => { if (signal === "SIGKILL") throw error; });
    }
  });
  // Outside every temp root, or the hooks would be off for that reason instead.
  const caches = process.platform === "darwin" ? join(homedir(), "Library", "Caches", "kairos") : join(homedir(), ".cache", "kairos");
  mkdirSync(caches, { recursive: true });
  const open = mkdtempSync(join(caches, "ho-"));
  t.after(() => rmSync(open, { recursive: true, force: true }));
  const support = join(open, "s");
  mkdirSync(support, { mode: 0o700 });
  const repo = makeRepo(files.dir);
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "Hooks off" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "hooks", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Hooks off" });
  } finally {
    await store.close({ keep: true });
  }
  const typed = join(files.dir, "typed.jsonl");
  const binary = join(files.dir, "codex-fixture");
  writeFileSync(binary, `#!${process.execPath}
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
process.stdin.setRawMode(true);
for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
const command = process.argv.find((arg) => arg.startsWith('hooks={'))?.match(/command=("(?:\\\\.|[^"\\\\])*")/)?.[1];
let text = '';
let started = false;
process.stdin.on('data', async (d) => {
  text += d.toString('utf8');
  if (!/[\\r\\n]$/.test(text)) return;
  appendFileSync(${JSON.stringify(typed)}, JSON.stringify(text) + '\\n'); text = '';
  for (const event of command === undefined ? [] : started ? ['Stop'] : ['SessionStart', 'Stop']) {
    const child = spawn('/bin/sh', ['-c', JSON.parse(command)], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: '0193a3c4-0000-7000-8000-00000000c0d1', ...(event === 'Stop' ? { turn_id: 'turn-' + Date.now() } : { source: 'startup' }) }));
    await once(child, 'exit');
  }
  started = true;
});
setInterval(() => {}, 1000);
`);
  chmodSync(binary, 0o755);
  const codexHome = join(files.dir, "codex-home");
  mkdirSync(codexHome);
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  daemon = await startDaemon({
    support, supportOverridden: true, version: "test", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir,
    echo: (line) => { const event = JSON.parse(line); if (event.event === "host.start") hostPid = event.pid; },
  });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] })).ok, true);
  const call = async (type, body) => { const r = await client.request(type, body); assert.equal(r.ok, true, `${type}: ${JSON.stringify(r.error)}`); return r.body; };
  const kairos = async (...args) => {
    let out = "";
    let err = "";
    const code = await run([...args, "--support", support], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: homedir() } });
    return { code, out, err };
  };
  const launch = async () => {
    const made = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex", title: "Hooks",
      provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] }, cols: 80, rows: 24 });
    const key = { session_id: made.session_id, runtime_epoch: made.runtime_epoch };
    await call("session.attach", { ...key, after_seq: null, view_id: "hooks" });
    const lease = await call("lease.acquire", { ...key, view_id: "hooks", takeover: true });
    client.input(key, 1, lease.lease_gen, "first turn\r");
    return made.agent_id;
  };
  const got = async (agentId) => (await call("agent.get", { agent_id: agentId })).agent;
  const lines = () => (existsSync(typed) ? readFileSync(typed, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

  chmodSync(open, 0o775);
  const blocked = await launch();
  await until("the first turn", () => lines().length === 1);
  const shown = `~/${open.slice(homedir().length + 1)}`;
  const command = `chmod go-w ${shown}`;
  const sentence = `This agent cannot receive messages or scheduled prompts, because other accounts can change ${shown}: run \`${command}\`, then restart the agent.`;
  assert.deepEqual((await got(blocked)).hooks_off, { messages: "none", text: sentence, command });
  const get = await kairos("agent", "get", blocked);
  assert.equal(get.code, EXIT.ok, get.err);
  assert.ok(get.out.includes(`messages    ${sentence}\n`), get.out);
  const refused = await kairos("agent", "message", blocked, "hello");
  assert.notEqual(refused.code, EXIT.ok);
  assert.ok(refused.err.includes(sentence), refused.err);
  assert.deepEqual((await call("schedule.list", { task_id: task.task_id })).schedules, [], "nothing is left to expire");

  execFileSync("/bin/sh", ["-c", command], { env: { HOME: homedir(), PATH: "/usr/bin:/bin" } });
  assert.match((await got(blocked)).hooks_off.text, /that is fixed now, so restart the agent\.$/);
  const fixed = await launch();
  await until("the new agent to wait for input", async () => (await got(fixed)).status?.state === "waiting_input");
  assert.equal("hooks_off" in (await got(fixed)), false);
  assert.equal((await kairos("agent", "message", fixed, "hello")).code, EXIT.ok);
  await until("the message", () => lines().some((l) => l === "\u001b[200~hello\u001b[201~\r"));
  assert.deepEqual(client.violations, []);
});
