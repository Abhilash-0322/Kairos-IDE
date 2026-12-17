// KAI-240 end to end: kairosd never submits a person's draft. A real in-process kairosd and PTY host run a
// scripted Codex that draws the input box the real one draws and submits what is in it on Enter. A person
// types without Enter, then a message is sent with the real CLI. The host keeps its screen copy as in the
// installed app, so kairosd reads the box. No model or network.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { EXIT, run } from "@kairos/cli";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { SnapshotBridge } from "../../../services/kairosd/dist/snapshots.js";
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


const FIXTURE = (typed) => `#!${process.execPath}
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
process.stdin.setRawMode(true);
for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
const command = process.argv.find((arg) => arg.startsWith('hooks={'))?.match(/command=("(?:\\\\.|[^"\\\\])*")/)?.[1];
const bordered = !process.argv.some((arg) => arg.includes('draft_box="plain"'));
const rule = '\\x1b[38;5;240m' + '\u2500'.repeat(60) + '\\x1b[0m';
let box = '';
let started = false;
let dialog = false;
const draw = () => {
  if (dialog) { process.stdout.write('\\x1b[H\\x1b[2JPick one\\r\\n  1. Summary\\r\\n\u203a 2. Everything\\r\\n\\r\\n\\x1b[2menter select \u00b7 esc back\\x1b[0m'); return; }
  const row = box === '' ? '\u203a \\x1b[2mAsk Codex to do anything\\x1b[0m' : '\u203a ' + box.replaceAll('\\n', '\\r\\n  ');
  process.stdout.write('\\x1b[H\\x1b[2JScripted agent\\r\\n\\r\\n' + (bordered ? rule + '\\r\\n' + row + '\\r\\n' + rule : row) + '\\r\\n  footer');
};
async function submit() {
  appendFileSync(${JSON.stringify(typed)}, JSON.stringify(box) + '\\n');
  box = '';
  draw();
  for (const event of started ? ['UserPromptSubmit', 'Stop'] : ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const child = spawn('/bin/sh', ['-c', JSON.parse(command)], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: '0193a3c4-0000-7000-8000-00000000c0d2', ...(event === 'SessionStart' ? { source: 'startup' } : { turn_id: 'turn-' + Date.now() }) }));
    await once(child, 'exit');
  }
  started = true;
}
process.stdin.on('data', (d) => {
  if (dialog && d.toString('utf8') !== '\\x1b') { appendFileSync(${JSON.stringify(typed)}, JSON.stringify('the dialog got ' + d) + '\\n'); return; }
  for (const c of d.toString('utf8').replaceAll('\\x1b[200~', '').replaceAll('\\x1b[201~', '')) {
    if (c === '\\r' || (c === '\\n' && !started)) void submit(); // A first Enter typed before raw mode arrives as \\n.
    else if (c === '\\x03' || c === '\\x15') box = '';
    else if (c === '\\x14') box += 'put there by a shortcut'; // Two keys kairosd does not follow: the screen decides.
    else if (c === '\\x17') box = '';
    else if (c === '\\x07') dialog = true;
    else if (c === '\\x1b') dialog = false;
    else if (c === '\\x7f') box = box.slice(0, -1);
    else box += c;
  }
  draw();
});
draw();
setInterval(() => {}, 1000);
`;

/** Screen snapshots kairosd asked for. */
let reads = 0;
const capture = SnapshotBridge.prototype.capture;
SnapshotBridge.prototype.capture = function (...args) { reads += 1; return capture.apply(this, args); };

const MODEL = fileURLToPath(new URL("../../../services/kairos-term/main.mjs", import.meta.url));
const WAITING = "A message is waiting for this agent, because its input box holds text that was not sent. Send or clear that text, and Kairos delivers the message.";

test("a message waits for a person's draft: never submitted with it, sent once the box is clear, not sent at its latest time", { timeout: 180_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon;
  let client;
  let hostPid = null;
  const files = scratch("kairos-draft-daemon-");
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
  // Outside every temp root, or kairosd turns the hooks off.
  const caches = process.platform === "darwin" ? join(homedir(), "Library", "Caches", "kairos") : join(homedir(), ".cache", "kairos");
  mkdirSync(caches, { recursive: true });
  const root = mkdtempSync(join(caches, "dr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const support = join(root, "s");
  mkdirSync(support, { mode: 0o700 });
  const repo = makeRepo(files.dir);
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "Drafts" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "drafts", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Drafts" });
  } finally {
    await store.close({ keep: true });
  }
  const typed = join(files.dir, "typed.jsonl");
  const binary = join(files.dir, "codex-fixture");
  writeFileSync(binary, FIXTURE(typed));
  chmodSync(binary, 0o755);
  // kairosd's development start turns the host's screen copy off; this puts back what the installed service passes.
  const host = join(files.dir, "host");
  const quoted = (path) => `'${path.replaceAll("'", "'\\''")}'`;
  writeFileSync(host, `#!/bin/sh\nexec ${quoted(process.env.KAIROS_PTY_BIN)} "$1" "$2" "$3" "$4" --model process --model-entry ${quoted(MODEL)} --node-path ${quoted(realpathSync(process.execPath))} "$7" "$8"\n`);
  chmodSync(host, 0o755);
  const codexHome = join(files.dir, "codex-home");
  mkdirSync(codexHome);
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  daemon = await startDaemon({
    support, supportOverridden: true, version: "test", hostBin: host, strictKsp: true, migrationsDir: schema.dir,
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
  const lines = () => (existsSync(typed) ? readFileSync(typed, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const got = async (agentId) => (await call("agent.get", { agent_id: agentId })).agent;
  const idle = (agentId) => until("the agent to wait for input", async () => (await got(agentId)).status?.state === "waiting_input");
  const waiting = (agentId) => until("the waiting message to show", async () => (await got(agentId)).messages_waiting);
  let position = 0;
  /** What a person does in the terminal: take the keyboard, then type. */
  const type = async (key, text) => {
    const lease = await call("lease.acquire", { ...key, view_id: "person", takeover: true });
    client.input(key, (position += 1), lease.lease_gen, text);
  };
  const launch = async (argv = []) => {
    const made = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex", title: "Drafts",
      provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", ...argv] }, cols: 80, rows: 24 });
    const key = { session_id: made.session_id, runtime_epoch: made.runtime_epoch };
    await until("the terminal to attach", async () => (await client.request("session.attach", { ...key, after_seq: null, view_id: "person" })).ok); // The screen copy starts after the agent.
    position = 0;
    const before = lines().length;
    await type(key, "first turn\r");
    await until("the first turn", () => lines().length === before + 1);
    await idle(made.agent_id);
    return { key, agentId: made.agent_id };
  };
  const message = async (agentId, text) => { const r = await kairos("agent", "message", agentId, text); assert.equal(r.code, EXIT.ok, r.err); };

  const { key, agentId } = await launch();
  await message(agentId, "no draft");
  await until("a message with no draft", () => lines().length === 2);
  await idle(agentId);

  await type(key, "half a thought");
  await sleep(1_500);
  await message(agentId, "hello one");
  assert.deepEqual(await waiting(agentId), { count: 1, text: WAITING });
  const shown = await kairos("agent", "get", agentId);
  assert.ok(shown.out.includes(`waiting     ${WAITING}\n`), shown.out);
  const before = reads;
  await sleep(7_000);
  assert.equal(reads, before, "nothing changed, so the screen is not read again");
  assert.deepEqual(lines(), ["first turn", "no draft"], "nothing was submitted while the draft stood");

  // The person finishes the sentence: the draft is intact, and the message follows on its own.
  await type(key, ", finished\r");
  await until("the message after the draft", () => lines().length === 4, 30_000);
  assert.deepEqual(lines().slice(2), ["half a thought, finished", "hello one"]);
  await idle(agentId);
  await until("the waiting line to go", async () => !("messages_waiting" in (await got(agentId))));

  // Ctrl+C empties the box, so it blocks nothing.
  await type(key, "never mind");
  await sleep(1_500);
  await message(agentId, "hello two");
  await waiting(agentId);
  await type(key, "\u0003");
  await until("the message after Ctrl+C", () => lines().length === 5, 30_000);
  assert.equal(lines()[4], "hello two");
  await idle(agentId);

  // The screen decides, not the keys: text a shortcut put in the box waits, and one a shortcut removed does not.
  await type(key, "\u0014");
  await sleep(1_500);
  await message(agentId, "hello again");
  await waiting(agentId);
  assert.equal(lines().length, 5);
  await type(key, "\u0017");
  await until("the message after the shortcut", () => lines().length === 6, 30_000);
  assert.equal(lines()[5], "hello again");
  await idle(agentId);

  // A dialog on an idle agent: the message is not typed into it, and Enter picks nothing.
  await type(key, "\u0007");
  await sleep(500);
  await message(agentId, "hello after the dialog");
  await sleep(6_000);
  assert.equal(lines().length, 6);
  await type(key, "\u001b");
  await until("the message after the dialog", () => lines().length === 7, 30_000);
  assert.equal(lines()[6], "hello after the dialog");
  await idle(agentId);

  // A prompt whose latest time passes ends as not sent and says why; the draft stays.
  await type(key, "still here");
  await sleep(1_500);
  const now = Date.now();
  const made = await call("schedule.add", { command_id: uuidv7(), schedule: { action: "resume", task_id: task.task_id, agent_id: agentId, title: "Late", prompt: "too late", fire_at: new Date(now + 500).toISOString(), expires_at: new Date(now + 8_000).toISOString() } });
  const id = made.schedule.id;
  const ended = await until("the prompt to expire", async () => (await call("schedule.list", { task_id: task.task_id })).schedules.find((s) => s.id === id && s.state === "expired"), 40_000);
  assert.equal(ended.outcome_detail, "Prompt was not sent: the agent's input box held text that was not sent until the latest delivery time.");
  await type(key, " and whole\r");
  await until("the kept draft", () => lines().length === 8);
  assert.equal(lines()[7], "still here and whole");

  // An agent whose box kairosd cannot read: what the person typed decides.
  const plain = await launch(["-c", 'draft_box="plain"']);
  await type(plain.key, "unread");
  await sleep(1_500);
  await message(plain.agentId, "hello three");
  await waiting(plain.agentId);
  await type(plain.key, "\u007f".repeat(6));
  await until("the message after the draft was deleted", () => lines().length === 10, 30_000);
  assert.equal(lines()[9], "hello three");
  assert.deepEqual(client.violations, []);
});
