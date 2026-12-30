// KAI-350 acceptance run (not part of any suite: it spends real model tokens).
// An isolated kairosd (in process, its own support folder) and its own kairos-pty run two real Claude
// agents (haiku). The receiver's input box holds a half-typed line, so a message to it expires: the
// sender gets exactly one line, without the message's text (KAI-240, KAI-281). Then the box is cleared
// and a second message arrives: the sender gets no line.
//
// Usage: KAIROS_PTY_BIN=<kairos-pty> node test/e2e-undelivered-live.mjs <log file>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { socketPath } from "./helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

const logPath = process.argv[2];
const t0 = Date.now();
const log = (line) => {
  const text = `[${new Date().toISOString()} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${line}`;
  console.log(text);
  appendFileSync(logPath, `${text}\n`);
};
async function until(what, read, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(300);
  }
}

const SHIPPED = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));
const root = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "e2e-undelivered-"));
const support = join(root, "support");
mkdirSync(support);
// As installed: the host runs the screen model.
const hostCopy = join(root, "kairos-pty-bin");
const hostBin = join(root, "kairos-pty");
copyFileSync(realpathSync(process.env.KAIROS_PTY_BIN), hostCopy);
const model = fileURLToPath(new URL("../../kairos-term/main.mjs", import.meta.url));
writeFileSync(hostBin, `#!/bin/zsh\nexec '${hostCopy}' "\${(@)argv/#%none/process}" --model-entry '${model}' --node-path '${process.execPath}'\n`);
execFileSync("/bin/chmod", ["755", hostCopy, hostBin]);
log(`root ${root}, kairosd ${execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}`);
const repo = makeRepo(root);
const store = await openIdentityStore({ supportDir: support, migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE] });
const project = await store.run("project.create", { name: "Undelivered e2e" });
const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "e2e", common_dir: repo.commonDir, primary_path: repo.primary } });
const task = await store.run("task.create", { project_id: project.project_id, title: "Undelivered e2e" });
await store.close({ keep: true });

const traces = [];
const hosts = new Set();
const daemon = await startDaemon({
  support, supportOverridden: true, version: "e2e", hostBin, strictKsp: true, migrationsDir: SHIPPED,
  echo: (line) => { const e = JSON.parse(line); traces.push(e); if (e.event === "host.start" && e.pid) hosts.add(e.pid); },
});
const client = await ksp.KspClient.connect(socketPath(support), { strict: true });
assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] })).ok, true);
const call = async (method, body) => {
  const r = await client.request(method, body, { timeoutMs: 20_000 });
  if (!r.ok) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.body;
};
const ESC = String.fromCharCode(27);
const { Terminal } = createRequire(new URL("../../../packages/terminal-state/package.json", import.meta.url))("@xterm/headless");
/** The rows on a session's screen now: every frame this client received, replayed in a terminal. */
async function rows(sessionId) {
  const term = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  for (const f of client.binaries) if (f.sessionId === sessionId) await new Promise((done) => term.write(Buffer.from(f.payload), done));
  const buffer = term.buffer.active;
  return Array.from({ length: 40 }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "").filter((l) => l !== "");
}
const agent = async (a) => (await call("agent.get", { agent_id: a.agent_id })).agent;
const idle = (a, name) => until(`${name} to wait for input`, async () => (await agent(a)).status?.state === "waiting_input", 90_000);

const made = [];
async function launch(name) {
  const s = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "claude", title: name, provider_options: { argv: ["--model", "haiku"], start_args: ["Reply with just the word ready."] }, cols: 120, rows: 40 });
  const a = { name, session_id: s.session_id, runtime_epoch: s.runtime_epoch, agent_id: s.agent_id, seq: 0 };
  made.push(a);
  const key = { session_id: a.session_id, runtime_epoch: a.runtime_epoch };
  // The screen model may still be starting with the session.
  await until("the attach", () => call("session.attach", { ...key, after_seq: null, view_id: `e2e-${name}` }).catch((e) => { if (/MODEL_UNAVAILABLE|"retryable":true/.test(e.message)) return null; throw e; }), 20_000);
  a.type = async (texts) => {
    const lease = await call("lease.acquire", { ...key, view_id: `e2e-${name}`, takeover: true });
    for (const text of texts) {
      client.input(key, ++a.seq, lease.lease_gen, text);
      await sleep(400);
    }
  };
  // Claude asks once about a new folder: Down to "Yes, I trust this …", then Enter.
  let trusted = false;
  a.conversation = await until(`${name}'s conversation`, async () => {
    if (!trusted && (await rows(a.session_id)).join("").replace(/\s+/g, "").includes("Yes,Itrustthis")) {
      trusted = true;
      // The dialog drops a key that comes right after it is drawn, so Down is sent until it shows.
      await until("the trust choice", async () => {
        if ((await rows(a.session_id)).some((l) => /❯ Yes, I trust/.test(l))) return true;
        await a.type([`${ESC}[B`]);
        return false;
      }, 20_000);
      await a.type(["\r"]);
    }
    return (await agent(a)).provider_session_id;
  }, 60_000);
  await idle(a, name);
  const projects = join(homedir(), ".claude", "projects");
  a.transcript = () => {
    const path = readdirSync(projects).map((d) => join(projects, d, `${a.conversation}.jsonl`)).find((p) => existsSync(p));
    assert.ok(path !== undefined, `no transcript of ${name}`);
    return readFileSync(path, "utf8");
  };
  log(`${name} ready: agent ${a.agent_id}`);
  return a;
}
/** What was submitted to an agent as user prompts, from its own transcript. */
const prompts = (a) => a.transcript().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "user" && typeof e.message?.content === "string").map((e) => e.message.content);
const lines = (a) => prompts(a).filter((p) => p.includes("a message you sent") || p.includes("messages you sent"));

let failed = null;
try {
  await call("settings.update", { command_id: uuidv7(), changes: { "permissions.claude": "bypass" } });
  const [sender, receiver] = await Promise.all([launch("Sender"), launch("Receiver")]);
  const send = async (text, seconds) => (await call("schedule.add", { command_id: uuidv7(), schedule: {
    action: "resume", task_id: task.task_id, agent_id: receiver.agent_id, title: "Message", prompt: text, sender_session_id: sender.session_id,
    fire_at: new Date().toISOString(), expires_at: new Date(Date.now() + seconds * 1000).toISOString(),
  } })).schedule.id;
  const row = async (id) => (await call("schedule.list", {})).schedules.find((s) => s.id === id);

  await receiver.type(["half typed, not sent"]);
  const lost = await send("Reply with just the word MARMALADE.", 20);
  const ended = await until("the first message to end", async () => { const s = await row(lost); return s !== undefined && !["pending", "claimed"].includes(s.state) ? s : null; }, 60_000);
  log(`message 1 behind a half-typed line: ${ended.state}, ${ended.outcome_detail}`);
  // failed when the latest time passes while kairosd is looking at the box, expired when it passes between two looks.
  assert.ok(ended.state === "expired" || (ended.state === "failed" && ended.outcome_detail.includes("latest delivery time passed")), ended.state);
  await until("the sender's line", () => lines(sender).length > 0, 60_000);
  log(`sender got: ${JSON.stringify(lines(sender))}`);

  // Ctrl+U empties Claude's input box.
  await receiver.type([String.fromCharCode(21)]);
  await idle(receiver, "Receiver");
  const arrives = await send("Reply with just the word PAPAYA.", 60);
  await until("the second message to arrive", async () => (await row(arrives))?.state === "completed" && prompts(receiver).some((p) => p.includes("PAPAYA")), 60_000);
  log("message 2 arrived: completed, and in the receiver's transcript");
  // Past the one-line-a-minute gap and a sweep, so a wrong second line would show.
  await sleep(75_000);
  const all = lines(sender);
  log(`sender's lines at the end: ${all.length}; receiver's prompts: ${JSON.stringify(prompts(receiver))}`);
  assert.equal(all.length, 1);
  assert.match(all[0], /a message you sent did not arrive: to "Receiver"/);
  assert.ok(!all[0].includes("MARMALADE") && !all[0].includes("PAPAYA"), "never a message's text");
  assert.ok(!prompts(receiver).some((p) => p.includes("MARMALADE")), "the expired message was never typed");
} catch (error) {
  failed = error;
  log(`FAIL: ${error.message}`);
  for (const a of made) log(`${a.name} screen:\n${(await rows(a.session_id).catch((e) => [e.message])).slice(-15).join("\n")}`);
} finally {
  for (const a of made) await client.request("session.terminate", { command_id: uuidv7(), session_id: a.session_id, runtime_epoch: a.runtime_epoch, grace_ms: 2_000 });
  await sleep(3_000);
  client.close();
  daemon.stop();
  await daemon.stopped;
  for (const pid of hosts) { try { process.kill(pid, "SIGKILL"); } catch {} }
  writeFileSync(join(root, "traces.jsonl"), traces.map((e) => JSON.stringify(e)).join("\n"));
}
log(failed === null ? "RESULT PASS" : "RESULT FAIL");
process.exit(failed === null ? 0 : 1);
