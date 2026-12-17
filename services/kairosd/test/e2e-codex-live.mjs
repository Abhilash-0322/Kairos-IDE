// KAI-156 lane H, a live acceptance run (not part of any suite: it spends real Codex tokens).
// An isolated kairosd (in process, its own support folder) and its own kairos-pty run the installed
// Codex, one session at a time, launched with the real CLI:
//   A  --permissions bypass --exit-when-done: the sandbox and approvals are off, the turn end is seen,
//      and the session ends by itself with an idle exit.
//   B  Settings' default (permissions.codex = auto) and --exit-when-idle 1; then `session resume` into
//      the same conversation, which still remembers, and which exits idle again.
//   C  Settings' default ask: an escalation shows waiting_approval, Esc ends the turn (Interrupt),
//      /compact fires Pre/PostCompact.
//   D  no tokens: a stand-in binary that says it is codex-cli 0.178.0 (not reviewed) still launches, and
//      the CLI warns about --permissions and --exit-when-done; the installed Codex gets no warning.
//
// Usage: KAIROS_PTY_BIN=<kairos-pty> node test/e2e-codex-live.mjs <log file> [A,B,C,D]
// Evidence: tasks/KAI-156/evidence/H/ (2026-12-15, codex-cli 0.177.4).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { socketPath } from "./helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

// The caller may itself be a Kairos agent: none of its identity reaches the scratch kairosd or Codex.
for (const name of Object.keys(process.env)) if (/^(KAIROS_(?!PTY_BIN$)|CODEX_|CLAUDE)/.test(name)) delete process.env[name];

const [logPath, only = "A,B,C,D"] = process.argv.slice(2);
const runs = new Set(only.split(","));
const t0 = Date.now();
const log = (line) => {
  const text = `[${new Date().toISOString()} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${line}`;
  console.log(text);
  appendFileSync(logPath, `${text}\n`);
};
const SHIPPED = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));
const CLI = fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url));
const CODEX = "/opt/homebrew/bin/codex";

async function until(what, read, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(250);
  }
}

const root = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "e2e-codex-"));
const support = join(root, "support");
mkdirSync(support);
const hostBin = join(root, "kairos-pty");
copyFileSync(realpathSync(process.env.KAIROS_PTY_BIN), hostBin);
execFileSync("/bin/chmod", ["755", hostBin]);
log(`root ${root}; kairosd ${execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}; ${spawnSync(CODEX, ["--version"], { encoding: "utf8" }).stdout.trim()}`);
const repo = makeRepo(root);
const store = await openIdentityStore({ supportDir: support, migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE] });
const project = await store.run("project.create", { name: "Codex live" });
const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "e2e", common_dir: repo.commonDir, primary_path: repo.primary } });
const task = await store.run("task.create", { project_id: project.project_id, title: "Codex live" });
await store.close({ keep: true });

const traces = [];
const hosts = new Set();
const daemon = await startDaemon({
  support, supportOverridden: true, version: "e2e", hostBin, strictKsp: true, migrationsDir: SHIPPED,
  echo: (line) => { const e = JSON.parse(line); traces.push(e); if (e.event === "host.start" && e.pid) hosts.add(e.pid); },
});
const client = await ksp.KspClient.connect(socketPath(support), { strict: true });
assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: ["terminal.stream", "event.push"] })).ok, true);
const call = async (method, body) => {
  const r = await client.request(method, body);
  if (!r.ok) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.body;
};
const cli = (args, rest = []) => new Promise((done) => {
  const p = spawn(process.execPath, [CLI, ...args, "--support", support, ...(rest.length ? ["--", ...rest] : [])], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => { log(`$ kairos ${args.join(" ")} ${rest.length ? `-- ${rest.join(" ")}` : ""}\n  exit ${code}\n  stdout ${out.trim()}\n  stderr ${err.trim()}`); done({ code, out, err }); });
});
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const STRIP = [new RegExp(`${ESC}\\[[0-9;?<>=]*[ -/]*[@-~]`, "g"), new RegExp(`${ESC}[\\]P^_][^${BEL}${ESC}]*(${BEL}|${ESC}\\\\)`, "g"), new RegExp(`${ESC}.`, "g")];
const screen = (id, bytes = 900) => STRIP.reduce((s, re) => s.replace(re, " "), Buffer.concat(client.binaries.filter((f) => f.sessionId === id).map((f) => Buffer.from(f.payload))).toString("utf8")).replace(/\s+/g, " ").slice(-bytes);
const agent = async (id) => (await call("agent.get", { agent_id: id })).agent;

/** Follows an agent's status, logging each change of state, source, or provider state. */
function follow(agentId) {
  const seen = [];
  let stop = false;
  const done = (async () => {
    for (let last = ""; !stop; await sleep(100)) {
      const s = (await agent(agentId).catch(() => null))?.status;
      if (!s) continue;
      const key = `${s.state} source=${s.source} channel=${s.channel ?? null}`;
      if (key !== last) { last = key; seen.push(s.state); log(`  status ${key}`); }
    }
  })();
  return { seen, stop: async () => { stop = true; await done; } };
}
async function launch(prompt, flags) {
  const r = await cli(["session", "create", "--task", task.task_id, "--repository", repository.repository_id, "--provider", "codex", "--binary", CODEX, "--cols", "120", "--rows", "40", "--json", "--prompt", prompt, ...flags]);
  assert.equal(r.code, 0);
  const b = JSON.parse(r.out);
  const body = b.body ?? b.response?.body ?? b;
  const s = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, agent_id: body.agent_id, warnings: body.warnings };
  await attach(s);
  return s;
}
async function attach(s) {
  await client.request("session.attach", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, after_seq: null, view_id: `v-${s.runtime_epoch}` });
}
function rollout(thread) {
  const dir = join(homedir(), ".codex", "sessions");
  const day = new Date();
  const folder = join(dir, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  const name = readdirSync(folder).find((n) => n.includes(thread));
  return name === undefined ? null : join(folder, name);
}
/** Facts from the rollout, never its message text. */
function rolloutFacts(thread) {
  const path = rollout(thread);
  const rows = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const meta = rows.find((r) => r.type === "session_meta").payload;
  const turns = rows.filter((r) => r.type === "turn_context").map((r) => ({ approval: r.payload.approval_policy, sandbox: r.payload.sandbox_policy }));
  const events = rows.filter((r) => r.type === "event_msg").map((r) => r.payload.type).filter((t) => /^(task_|turn_)/.test(t));
  return { file: path.split("/").at(-1), meta_id_is_thread: meta.id === thread, meta_session_id_is_thread: meta.session_id === thread, cwd_is_worktree: meta.cwd.startsWith(root), cli_version: meta.cli_version, source: meta.source, turns, events };
}
async function argvOf() {
  const line = spawnSync("/bin/ps", ["-axo", "pid,command", "-ww"], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.includes(root) && /\bcodex\b/.test(l) && l.includes(" -C "));
  return line.map((l) => l.replace(/hooks=\{.*?\}\}\}/, "hooks={…}").replace(/--token [0-9a-f]+/g, "--token …").slice(0, 420));
}
async function ended(s, ms) {
  const v = await until("the session to end", async () => { // session.list answers one row per epoch.
    return (await call("session.list", { task_id: task.task_id })).sessions.find((x) => x.session_id === s.session_id && x.runtime_epoch === s.runtime_epoch && x.state === "exited") ?? null; }, ms);
  log(`  ended: state ${v.state} exit ${JSON.stringify(v.exit ?? null)} end_cause ${JSON.stringify(v.end_cause ?? null)}`);
  return v;
}
/** Types into one session under one lease. */
async function typist(s) {
  const key = { session_id: s.session_id, runtime_epoch: s.runtime_epoch };
  const lease = await call("lease.acquire", { ...key, view_id: `v-${s.runtime_epoch}`, takeover: true });
  let seq = 0;
  return async (text) => { client.input(key, ++seq, lease.lease_gen, text); await sleep(500); };
}
/** Every hook event kairosd accepted for this session, in order. */
function hookEvents(s) {
  const db = new DatabaseSync(join(support, "data", "kairos.db"), { readOnly: true });
  try {
    return db.prepare("select payload_json from observations where source = 'hook' and agent_id = ? order by observed_at, id").all(s.agent_id)
      .map((r) => JSON.parse(r.payload_json)).filter((p) => p.session_id === s.session_id)
      .map((p) => `${p.runtime_epoch}:${p.provider_state}${p.detail?.source ? `(${p.detail.source})` : ""}->${p.state}`).join(" ");
  } finally { db.close(); }
}

let failed = null;
try {
  if (runs.has("A")) {
    log("== A: --permissions bypass --exit-when-done");
    const mark = traces.length;
    const outside = join(root, "outside-the-worktree.txt");
    const s = await launch(`Run exactly this shell command: printf '%s' "$CODEX_THREAD_ID" > ${outside}. Then reply with just the word done.`, ["--permissions", "bypass", "--exit-when-done"]);
    const f = follow(s.agent_id);
    const thread = await until("the conversation id", async () => (await agent(s.agent_id)).provider_session_id, 90_000);
    log(`  argv ${JSON.stringify(await argvOf())}`);
    const v = await ended(s, 240_000);
    await f.stop();
    log(`  thread ${thread}; child env CODEX_THREAD_ID matches: ${existsSync(outside) && readFileSync(outside, "utf8") === thread} (a write outside the worktree)`);
    log(`  rollout ${JSON.stringify(rolloutFacts(thread))}`);
    for (const t of traces.slice(mark).filter((e) => /idle_exit/.test(e.event))) log(`  trace ${JSON.stringify(t)}`);
    log(`  hooks ${hookEvents(s)}`);
    assert.equal(v.end_cause?.reason, "idle_exit");
    assert.ok(f.seen.includes("waiting_input"));
    assert.deepEqual(rolloutFacts(thread).turns.map((t) => [t.approval, t.sandbox.type]), [["never", "danger-full-access"]]);
  }
  if (runs.has("B")) {
    log("== B: Settings' default auto, --exit-when-idle 1, then resume");
    await call("settings.update", { command_id: uuidv7(), changes: { "permissions.codex": "auto" } });
    const s = await launch("Remember the word heron. Reply with just the word ready.", ["--exit-when-idle", "1"]);
    let f = follow(s.agent_id);
    const thread = await until("the conversation id", async () => (await agent(s.agent_id)).provider_session_id, 90_000);
    log(`  argv ${JSON.stringify(await argvOf())}`);
    let v = await ended(s, 300_000);
    await f.stop();
    assert.equal(v.end_cause?.reason, "idle_exit");
    assert.equal(v.end_cause?.idle_minutes, 1);
    const r = await cli(["session", "resume", s.session_id, "--json"]);
    assert.equal(r.code, 0);
    const s2 = { ...s, runtime_epoch: JSON.parse(r.out).response.body.runtime_epoch };
    assert.equal(s2.runtime_epoch, 2);
    await attach(s2);
    f = follow(s.agent_id);
    log(`  resumed epoch ${s2.runtime_epoch}; argv ${JSON.stringify(await argvOf())}`);
    await cli(["agent", "message", s.agent_id, "Which word did I ask you to remember? Reply with just that word."]);
    await until("the resumed turn", () => rolloutFacts(thread).events.filter((e) => e === "task_complete").length >= 2, 120_000);
    log(`  resumed screen ${JSON.stringify(screen(s.session_id, 700))}`);
    log(`  conversation still ${(await agent(s.agent_id)).provider_session_id === thread}; rollout ${JSON.stringify(rolloutFacts(thread))}`);
    const last = readFileSync(rollout(thread), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.payload?.type === "task_complete").at(-1);
    log(`  second turn's last message: ${JSON.stringify(last.payload.last_agent_message ?? null)}`);
    v = await ended(s2, 300_000);
    await f.stop();
    log(`  hooks ${hookEvents(s)}`);
    assert.match(String(last.payload.last_agent_message), /heron/i);
    assert.equal(v.end_cause?.reason, "idle_exit");
    assert.deepEqual(rolloutFacts(thread).turns.map((t) => [t.approval, t.sandbox.type]), [["never", "workspace-write"], ["never", "workspace-write"]]);
  }
  if (runs.has("C")) {
    log("== C: Settings' default ask: approval wait, interrupt, compact");
    await call("settings.update", { command_id: uuidv7(), changes: { "permissions.codex": "ask" } });
    const s = await launch(`Run exactly this shell command, requesting escalated permissions because it writes outside the sandbox: touch ${homedir()}/Library/Caches/kairos/e2e-codex-approval-probe`, []);
    const f = follow(s.agent_id);
    const thread = await until("the conversation id", async () => (await agent(s.agent_id)).provider_session_id, 90_000);
    log(`  argv ${JSON.stringify(await argvOf())}`);
    const state = async () => (await agent(s.agent_id)).status?.state;
    await until("waiting_approval", async () => (await state()) === "waiting_approval", 120_000);
    await sleep(1_500);
    log(`  approval screen ${JSON.stringify(screen(s.session_id))}`);
    const type = await typist(s);
    await type(ESC);
    await until("waiting_input after Esc", async () => (await state()) === "waiting_input", 30_000);
    await sleep(2_000);
    await type(`${ESC}[200~/compact${ESC}[201~`);
    await type("\r");
    await sleep(25_000);
    log(`  after /compact ${JSON.stringify(screen(s.session_id))}; state ${await state()}`);
    log(`  rollout ${JSON.stringify(rolloutFacts(thread))}`);
    log(`  hooks ${hookEvents(s)}`);
    assert.match(hookEvents(s), /PermissionRequest->waiting_approval.*Interrupt->waiting_input.*PreCompact->running.*PostCompact->running/);
    await f.stop();
    await call("session.terminate", { command_id: uuidv7(), session_id: s.session_id, runtime_epoch: s.runtime_epoch, grace_ms: 2_000 });
    await ended(s, 30_000);
  }
  if (runs.has("D")) {
    log("== D: an unreviewed version warns, in text and in --json");
    const fake = join(root, "codex-unreviewed");
    writeFileSync(fake, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.178.0"; exit 0; fi\nexec sleep 20\n');
    chmodSync(fake, 0o755);
    const create = ["session", "create", "--task", task.task_id, "--repository", repository.repository_id, "--provider", "codex", "--binary", fake, "--permissions", "bypass", "--exit-when-done"];
    const live = async () => { for (const s of (await call("session.list", { task_id: task.task_id })).sessions) if (s.state !== "exited") { await call("session.terminate", { command_id: uuidv7(), session_id: s.session_id, runtime_epoch: s.runtime_epoch, grace_ms: 2_000 }); await ended(s, 30_000); } };
    const human = await cli(create);
    assert.equal(human.code, 0);
    assert.match(human.err, /^WARNING: --permissions bypass will not apply: .*0\.178\.0.*\nWARNING: --exit-when-done will not apply: /);
    await live();
    const json = await cli([...create, "--json"]);
    assert.equal(json.code, 0);
    assert.equal(JSON.parse(json.out).response.body.warnings.length, 2);
    await live();
    const add = await cli(["schedule", "add", task.task_id, "Later", "Say hi.", "--provider", "codex", "--permissions", "bypass", "--exit-when-idle", "1", "--in", "600", "--json"]);
    assert.equal(add.code, 0);
    assert.equal(JSON.parse(add.out).response.body.warnings, undefined, "the installed 0.177 honors both");
  }
} catch (error) {
  failed = error;
  log(`FAILED: ${error.stack ?? error}`);
  for (const s of (await call("session.list", { task_id: task.task_id })).sessions) log(`  ${s.session_id} ${s.state}: ${JSON.stringify(screen(s.session_id, 1500))}`);
  for (const e of traces.filter((e) => /fail|refus|error|reject|unavail/.test(`${e.event} ${e.outcome ?? ""}`)).slice(-20)) log(`  trace ${JSON.stringify(e)}`);
} finally {
  for (const s of (await call("session.list", { task_id: task.task_id }).catch(() => ({ sessions: [] }))).sessions) {
    if (s.state !== "exited") await client.request("session.terminate", { command_id: uuidv7(), session_id: s.session_id, runtime_epoch: s.runtime_epoch, grace_ms: 2_000 });
  }
  await sleep(3_000);
  client.close();
  daemon.stop();
  await daemon.stopped;
  for (const pid of hosts) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  writeFileSync(join(root, "traces.jsonl"), traces.map((e) => JSON.stringify(e)).join("\n"));
  log(`traces ${join(root, "traces.jsonl")}; ${failed ? "FAILED" : "OK"}`);
  process.exit(failed ? 1 : 0);
}
