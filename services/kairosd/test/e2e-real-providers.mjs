// KAI-159 lane 2, lead's acceptance run (not part of any suite: it spends real model tokens).
// An isolated kairosd (in process, its own support folder) and its own kairos-pty run one real
// Claude (haiku), one real Codex and one real Kimi agent; Claude is mid-turn (a long shell command).
// session.suspend_for_restart closes all three; a simulated restart (kairosd SIGTERM with its stop
// marker, then the host killed outright) is followed by a new kairosd that resumes all three into
// their own conversations, and only the mid-turn Claude gets the D5 note.
//
// Usage: KAIROS_PTY_BIN=<kairos-pty> node test/e2e-real-providers.mjs <log file>
// Evidence: tasks/KAI-159/evidence/lane2/e2e-real-providers.log (2026-12-07).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
const SHIPPED = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));
const BIN = { codex: "/opt/homebrew/bin/codex", kimi: join(homedir(), ".kimi-code/bin/kimi") };

async function until(what, read, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(500);
  }
}

const root = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "e2e-"));
const support = join(root, "support");
mkdirSync(support);
const hostBin = join(root, "kairos-pty");
copyFileSync(realpathSync(process.env.KAIROS_PTY_BIN), hostBin);
execFileSync("/bin/chmod", ["755", hostBin]);
log(`root ${root}`);
log(`kairos-pty ${process.env.KAIROS_PTY_BIN} (copied), kairosd ${execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}`);
for (const [name, bin] of [["claude", "claude"], ["codex", BIN.codex], ["kimi", BIN.kimi]]) {
  log(`${name} ${spawnSync("/bin/zsh", ["-lc", `${bin} --version`], { encoding: "utf8" }).stdout.trim().split("\n")[0]}`);
}
const repo = makeRepo(root);
const store = await openIdentityStore({ supportDir: support, migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE] });
const project = await store.run("project.create", { name: "Restart e2e" });
const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "e2e", common_dir: repo.commonDir, primary_path: repo.primary } });
const task = await store.run("task.create", { project_id: project.project_id, title: "Restart e2e" });
await store.close({ keep: true });

const traces = [];
const hosts = new Set();
let daemon;
let client;
const start = async () => {
  daemon = await startDaemon({
    support, supportOverridden: true, version: "e2e", hostBin, strictKsp: true, migrationsDir: SHIPPED,
    echo: (line) => { const e = JSON.parse(line); traces.push(e); if (e.event === "host.start" && e.pid) hosts.add(e.pid); },
  });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: ["terminal.stream", "event.push"] });
  assert.equal(hello.ok, true);
};
const call = async (method, body) => {
  const r = await client.request(method, body);
  if (!r.ok) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.body;
};
// Terminal escapes, built from strings (ESC and BEL are control characters).
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CSI = new RegExp(`${ESC}\\[[0-9;?<>=]*[ -/]*[@-~]`, "g");
const OSC = new RegExp(`${ESC}[\\]P^_][^${BEL}${ESC}]*(${BEL}|${ESC}\\\\)`, "g");
const ESC_ANY = new RegExp(`${ESC}.`, "g");
/** The session's recent output as plain text (ANSI stripped), from the frames this client received. */
const screen = (sessionId, bytes = 1500) => {
  const all = Buffer.concat(client.binaries.filter((f) => f.sessionId === sessionId).map((f) => Buffer.from(f.payload)));
  return all.toString("utf8").slice(-bytes * 4).replace(CSI, "").replace(OSC, "").replace(ESC_ANY, "").replace(/[^\S\n]+/g, " ").replace(/\n\s*\n+/g, "\n").slice(-bytes);
};
const attachAll = async (tag) => {
  for (const [provider, s] of Object.entries(launched)) {
    const view = (await sessions()).find((v) => v.session_id === s.session_id);
    if (view) await client.request("session.attach", { session_id: s.session_id, runtime_epoch: view.runtime_epoch, after_seq: null, view_id: `e2e-${tag}-${provider}` }).catch(() => undefined);
  }
};
const dump = (label) => { for (const [provider, s] of Object.entries(launched)) log(`screen ${label} ${provider}: ${JSON.stringify(screen(s.session_id, 600))}`); };
const sessions = async () => (await call("session.list", { task_id: task.task_id })).sessions;
const agent = async (id) => (await call("agent.get", { agent_id: id })).agent;

let failed = null;
const launched = {};
try {
  await start();
  // The installed Mac's permission defaults, so the mid-turn shell command runs without a dialog.
  await call("settings.update", { command_id: uuidv7(), changes: { "permissions.claude": "bypass", "permissions.codex": "auto", "permissions.kimi": "auto" } });
  const settings = (await call("settings.get", {})).settings;
  log(`settings sessions.resume_after_restart=${settings["sessions.resume_after_restart"]} permissions claude=${settings["permissions.claude"]} codex=${settings["permissions.codex"]} kimi=${settings["permissions.kimi"]}`);

  const launch = async (provider, provider_options) => {
    const body = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider, provider_options, cols: 120, rows: 40 });
    launched[provider] = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, agent_id: body.agent_id };
    log(`launched ${provider}: agent ${body.agent_id} session ${body.session_id} epoch ${body.runtime_epoch}`);
  };
  await launch("claude", { argv: ["--model", "haiku"], start_args: ["Write a 5000-word short story about a lighthouse keeper, directly in your reply (no files, no tools)."] });
  await launch("codex", { binary: BIN.codex, argv: [], start_args: ["Reply with just the word one."] });
  await launch("kimi", { binary: BIN.kimi, argv: [] });

  await attachAll("gen1");
  // Kimi takes its first prompt typed (as Kairos's own Kimi launches do).
  const kimi = launched.kimi;
  await call("session.attach", { session_id: kimi.session_id, runtime_epoch: kimi.runtime_epoch, after_seq: null, view_id: "e2e-kimi" });
  await sleep(8_000);
  const lease = await call("lease.acquire", { session_id: kimi.session_id, runtime_epoch: kimi.runtime_epoch, view_id: "e2e-kimi", takeover: true });
  client.input({ session_id: kimi.session_id, runtime_epoch: kimi.runtime_epoch }, 1, lease.lease_gen, "\u001b[200~Reply with just the word one.\u001b[201~");
  await sleep(400);
  client.input({ session_id: kimi.session_id, runtime_epoch: kimi.runtime_epoch }, 2, lease.lease_gen, "\r");

  // First run in this scratch repository: Claude asks whether to trust it (an existing Kairos repo is
  // already trusted). Answer as a user would: Down to "Yes, I trust this folder", then Enter. The same
  // for the one-time bypass-permissions acknowledgement if it shows.
  const claude = launched.claude;
  const claudeLease = await call("lease.acquire", { session_id: claude.session_id, runtime_epoch: claude.runtime_epoch, view_id: "e2e-gen1-claude", takeover: true });
  let claudeSeq = 0;
  const answered = new Set();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !(await agent(claude.agent_id)).provider_session_id) {
    const text = screen(claude.session_id, 800).replace(/\s+/g, "");
    for (const [key, marker] of [["trust", "Isthisaprojectyoucreatedoroneyoutrust"], ["bypass", "Yes,Iaccept"]]) {
      if (!answered.has(key) && text.includes(marker) && text.endsWith(text.slice(-40))) {
        answered.add(key);
        log(`claude dialog: ${key}; answering Down, Enter`);
        client.input({ session_id: claude.session_id, runtime_epoch: claude.runtime_epoch }, ++claudeSeq, claudeLease.lease_gen, "\u001b[B");
        await sleep(300);
        client.input({ session_id: claude.session_id, runtime_epoch: claude.runtime_epoch }, ++claudeSeq, claudeLease.lease_gen, "\r");
      }
    }
    await sleep(1_000);
  }
  const bound = {};
  for (const provider of ["claude", "codex", "kimi"]) {
    bound[provider] = await until(`${provider}'s conversation binding`, async () => (await agent(launched[provider].agent_id)).provider_session_id, 180_000);
    log(`${provider} bound conversation ${bound[provider]}`);
  }
  const stateOf = async (provider) => (await agent(launched[provider].agent_id)).status?.state;
  for (const provider of ["codex", "kimi"]) {
    await until(`${provider} idle at its prompt`, async () => (await stateOf(provider)) === "waiting_input", 180_000);
  }
  // Claude is mid-turn: still writing its long reply (its turn has not ended).
  await until("claude writing", async () => (await stateOf("claude")) === "running" && screen(launched.claude.session_id, 2000).length > 1500, 120_000);
  log(`claude is mid-turn; screen ${JSON.stringify(screen(launched.claude.session_id, 300))}`);
  await sleep(3_000);
  for (const provider of ["claude", "codex", "kimi"]) log(`before suspend: ${provider} state ${await stateOf(provider)}`);

  // ---- D4: the suspend, as Kairos.app sends it (its SUSPEND_DEADLINE_MS, 10 s).
  const began = Date.now();
  const answer = await call("session.suspend_for_restart", { command_id: uuidv7(), reason: "restart", deadline_ms: 10_000 });
  log(`session.suspend_for_restart -> ${JSON.stringify(answer)} in ${Date.now() - began} ms`);
  for (const e of traces.filter((e) => /^restart\.suspend/.test(e.event))) log(`trace ${JSON.stringify(e)}`);
  for (const s of await sessions()) log(`after suspend: ${Object.keys(launched).find((p) => launched[p].session_id === s.session_id)} epoch ${s.runtime_epoch} state ${s.state} ended ${s.ended ?? null}`);

  // ---- The simulated restart: kairosd SIGTERM (stop marker), then the host killed outright.
  client.close();
  daemon.stop("SIGTERM");
  log(`kairosd SIGTERM; stop marker written: ${existsSync(join(support, "run", "kairosd.stop-marker"))}`);
  await daemon.stopped;
  for (const pid of hosts) { try { process.kill(pid, "SIGKILL"); } catch {} }
  log(`kairos-pty ${[...hosts].join(",")} SIGKILL`);
  const firstHosts = new Set(hosts);
  hosts.clear();
  const mark = traces.length;
  await start();
  dump("before restart");
  const pass = await until("the auto-resume pass", async () => traces.slice(mark).find((e) => e.event === "restart.auto_resume"), 120_000);
  log(`trace ${JSON.stringify(traces.slice(mark).find((e) => e.event === "restart.context"))}`);
  log(`trace ${JSON.stringify(pass)}`);
  for (const provider of ["claude", "codex", "kimi"]) {
    const s = launched[provider];
    const view = await until(`${provider}'s new generation`, async () => (await sessions()).find((v) => v.session_id === s.session_id && v.runtime_epoch >= 2), 120_000);
    const now = await agent(s.agent_id);
    log(`${provider}: same session ${view.session_id === s.session_id}, epoch ${view.runtime_epoch}, state ${view.state}, conversation ${now.provider_session_id} (was ${bound[provider]})`);
  }
  // The resumed provider processes: each runs its own conversation id.
  await attachAll("gen2");
  await sleep(5_000);
  const ps = spawnSync("/bin/ps", ["-axo", "pid,ppid,command"], { encoding: "utf8" }).stdout.split("\n");
  for (const provider of ["claude", "codex", "kimi"]) {
    // Kimi's launcher re-executes under another argv; its resume argv is in the session.resume operation.
    const line = ps.find((l) => l.includes(bound[provider]) && !l.includes("e2e-real-providers"));
    log(`${provider} resumed process: ${line ? line.trim().replace(/--settings \{.*?\}( --|$)/, "--settings {…}$1").slice(0, 400) : "NOT FOUND"}`);
  }
  // D5: the note goes to the mid-turn agent only.
  const notes = await until("the D5 note", async () => {
    const n = traces.slice(mark).filter((e) => e.event === "restart.note");
    return n.length > 0 && n.some((e) => e.outcome === "sent") ? n : null;
  }, 180_000).catch((e) => { log(String(e.message)); return traces.slice(mark).filter((e) => e.event === "restart.note"); });
  for (const n of notes) log(`trace ${JSON.stringify(n)} (${Object.keys(launched).find((p) => launched[p].session_id === n.session_id)})`);
  // The note in Claude's own transcript, in the bound conversation.
  const projects = join(homedir(), ".claude", "projects");
  const transcript = readdirSync(projects).map((d) => join(projects, d, `${bound.claude}.jsonl`)).find((p) => existsSync(p));
  if (transcript) {
    const text = readFileSync(transcript, "utf8");
    log(`claude transcript ${transcript} (${statSync(transcript).size} bytes) holds the note: ${text.includes("A Mac restart interrupted your last turn")}, holds the first prompt: ${text.includes("lighthouse keeper")}`);
  } else log("claude transcript NOT FOUND");
  await sleep(20_000);
  dump("end");
  for (const s of await sessions()) log(`end: ${Object.keys(launched).find((p) => launched[p].session_id === s.session_id)} epoch ${s.runtime_epoch} state ${s.state}`);
  log(`new host ${[...hosts].filter((p) => !firstHosts.has(p)).join(",")}`);
} catch (error) {
  failed = error;
  log(`FAILED: ${error.stack ?? error}`);
  try { dump("at failure"); } catch {}
  for (const e of traces.filter((e) => /restart|launch\.(fail|refus)|error/.test(e.event)).slice(-20)) log(`trace ${JSON.stringify(e)}`);
} finally {
  try {
    for (const s of await sessions()) {
      if (s.ended == null) await client.request("session.terminate", { command_id: uuidv7(), session_id: s.session_id, runtime_epoch: s.runtime_epoch, grace_ms: 2_000 });
    }
    await sleep(3_000);
  } catch {}
  client?.close();
  if (daemon) { daemon.stop(); await daemon.stopped; }
  for (const pid of hosts) { try { process.kill(pid, "SIGKILL"); } catch {} }
  writeFileSync(join(root, "traces.jsonl"), traces.map((e) => JSON.stringify(e)).join("\n"));
  log(`traces kept at ${join(root, "traces.jsonl")}; done ${failed ? "FAILED" : "OK"}`);
  process.exit(failed ? 1 : 0);
}
