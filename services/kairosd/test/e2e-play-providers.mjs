// KAI-247 acceptance run (not part of any suite: it spends real model tokens).
// An isolated kairosd (in process, its own support folder) and its own kairos-pty launch one real
// agent per provider, pause it mid-turn (session.pause) and play it (session.resume), as the app's
// Pause and Play do. Each must record its turn as mid_turn, resume its own conversation, receive the
// pause note as a typed prompt, and work again. Codex first reads an image, so its turn's start lies
// before the transcript tail, the case that left a played Codex agent idle.
//
// Usage: KAIROS_PTY_BIN=<kairos-pty> node test/e2e-play-providers.mjs <log file> [provider...]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { PAUSE_MID_TURN_NOTE, TRANSCRIPT_TAIL_BYTES, transcriptPathFor } from "../dist/launch/restart.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { socketPath } from "./helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

const logPath = process.argv[2];
const STORY = "Write a 5000-word short story about a lighthouse keeper, directly in your reply (no files, no tools).";
const LAUNCH = {
  claude: { argv: ["--model", "haiku"], start_args: [STORY] },
  codex: { argv: [], start_args: [`Look at the image noise.png in this folder with your image viewing tool. Then: ${STORY}`] },
  copilot: { argv: [], start_args: ["-i", STORY] },
  gemini: { argv: [], start_args: ["-i", STORY] },
  antigravity: { argv: [], start_args: ["-i", STORY] },
  kimi: { argv: [] },
};
const providers = process.argv.length > 3 ? process.argv.slice(3) : Object.keys(LAUNCH);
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

/** A PNG of random pixels: it does not compress, so its base64 alone outgrows the transcript tail. */
function noisePng(side) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const SHIPPED = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));
const root = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "e2e-play-"));
const support = join(root, "support");
mkdirSync(support);
// A dev kairosd starts its host with `--model none`; the installed one runs the screen model, which
// Kimi's, Copilot's, Gemini's and Antigravity's readiness reads. Start it as installed.
const hostCopy = join(root, "kairos-pty-bin");
const hostBin = join(root, "kairos-pty");
copyFileSync(realpathSync(process.env.KAIROS_PTY_BIN), hostCopy);
const model = fileURLToPath(new URL("../../kairos-term/main.mjs", import.meta.url));
writeFileSync(hostBin, `#!/bin/zsh\nexec '${hostCopy}' "\${(@)argv/#%none/process}" --model-entry '${model}' --node-path '${process.execPath}'\n`);
execFileSync("/bin/chmod", ["755", hostCopy, hostBin]);
log(`root ${root}, kairosd ${execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}`);
const repo = makeRepo(root);
const noise = join(root, "noise.png");
writeFileSync(noise, noisePng(800));
const store = await openIdentityStore({ supportDir: support, migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE] });
const project = await store.run("project.create", { name: "Play e2e" });
const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "e2e", common_dir: repo.commonDir, primary_path: repo.primary } });
const task = await store.run("task.create", { project_id: project.project_id, title: "Play e2e" });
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
  const r = await client.request(method, body, { timeoutMs: 20_000 });
  if (!r.ok) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.body;
};
const ESC = String.fromCharCode(27);
/** The rows on the session's screen now: every frame this client received, replayed in a terminal. */
const { Terminal } = createRequire(new URL("../../../packages/terminal-state/package.json", import.meta.url))("@xterm/headless");
async function rows(sessionId, epoch) {
  const term = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  for (const f of client.binaries) if (f.sessionId === sessionId && f.runtimeEpoch === epoch) await new Promise((done) => term.write(Buffer.from(f.payload), done));
  const buffer = term.buffer.active;
  return Array.from({ length: 40 }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "").filter((l) => l !== "");
}
const agent = async (id) => (await call("agent.get", { agent_id: id })).agent;

async function run(provider) {
  const say = (line) => log(`${provider}: ${line}`);
  const made = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider, provider_options: LAUNCH[provider], cols: 120, rows: 40 });
  const { session_id, agent_id } = made;
  let epochNow = 1;
  // The screen model may still be starting with the session.
  const attach = (epoch) => until("the attach", () => call("session.attach", { session_id, runtime_epoch: epoch, after_seq: null, view_id: `e2e-${provider}` }).catch((e) => { if (/MODEL_UNAVAILABLE|"retryable":true/.test(e.message)) return null; throw e; }), 20_000);
  const type = async (epoch, texts) => {
    const lease = await call("lease.acquire", { session_id, runtime_epoch: epoch, view_id: `e2e-${provider}`, takeover: true });
    for (const [i, text] of texts.entries()) {
      client.input({ session_id, runtime_epoch: epoch }, i + 1, lease.lease_gen, text);
      await sleep(500);
    }
    await call("lease.release", { session_id, runtime_epoch: epoch, lease_gen: lease.lease_gen }).catch(() => {});
  };
  const state = async () => (await agent(agent_id)).status?.state;
  try {
    say(`launched session ${session_id}`);
    await attach(1);
    const cwd = (await call("workspace.inspect", { agent_id }).catch(() => null))?.workspace?.path ?? null;
    if (provider === "kimi") {
      await sleep(8_000);
      await type(1, [`${ESC}[200~${STORY}${ESC}[201~`, "\r"]);
    }
    // A scratch repository is new to Claude and Copilot, which ask about it once.
    const dialog = { claude: ["Isthisaprojectyoucreatedoroneyoutrust", [`${ESC}[B`, "\r"]], copilot: ["Doyoutrustthefilesinthisfolder?", ["\r"]] }[provider];
    let trusted = dialog === undefined;
    const bound = await until("its conversation", async () => {
      if (!trusted && (await rows(session_id, 1)).join("").replace(/\s+/g, "").includes(dialog[0])) {
        trusted = true;
        say("answering the trust dialog");
        await type(1, dialog[1]);
      }
      return (await agent(agent_id)).provider_session_id;
    }, 120_000);
    await until("a running turn", async () => (await state()) === "running", 60_000);
    const where = await facts(session_id, cwd);
    const log1 = () => transcriptPathFor({ provider, provider_session_id: bound, provider_home: null, cwd: where, session_id, runtime_epoch: 1 });
    if (provider === "codex") await until("a turn longer than the transcript tail", async () => { const p = log1(); return p !== null && statSync(p).size > TRANSCRIPT_TAIL_BYTES * 2; }, 120_000);
    await sleep(12_000);
    const size = log1() === null ? null : statSync(log1()).size;
    say(`conversation ${bound}, state ${await state()}, transcript ${size} bytes; pausing`);
    const began = Date.now();
    const paused = await call("session.pause", { command_id: uuidv7(), session_id });
    say(`session.pause -> ${JSON.stringify(paused)} in ${Date.now() - began} ms`);
    await until("the paused state", async () => (await state()) === "sleeping", 20_000);
    const played = Date.now();
    const resumed = await call("session.resume", { command_id: uuidv7(), session_id });
    say(`session.resume -> epoch ${resumed.runtime_epoch} in ${Date.now() - played} ms`);
    epochNow = resumed.runtime_epoch;
    await attach(epochNow);
    const note = await until("the pause note", async () => traces.find((e) => e.event === "restart.note" && e.session_id === session_id && (e.outcome === "sent" || e.attempt === 3)), 150_000);
    say(`note ${JSON.stringify(note)} ${Date.now() - played} ms after Play`);
    assert.equal(note.turn, "mid_turn");
    assert.equal(note.outcome, "sent");
    await until("a new turn", async () => (await state()) === "running", 30_000);
    say(`running again ${Date.now() - played} ms after Play`);
    const path = await until("the note in its transcript", async () => { const p = log1(); return p !== null && readFileSync(p, "utf8").includes(PAUSE_MID_TURN_NOTE) ? p : null; }, 30_000);
    const after = await agent(agent_id);
    assert.equal(after.provider_session_id, bound);
    say(`PASS: same conversation, the note is in ${path}`);
    return "PASS";
  } catch (error) {
    say(`FAIL: ${error.message}; state ${await state().catch(() => "?")}; screen:\n${(await rows(session_id, epochNow).catch((e) => [e.message])).join("\n")}`);
    for (const e of traces.filter((x) => x.session_id === session_id && /restart|fail|refus|note/.test(x.event)).slice(-6)) say(`trace ${JSON.stringify(e).slice(0, 400)}`);
    return `FAIL: ${error.message}`;
  } finally {
    const epoch = (await agent(agent_id).catch(() => null))?.runtime?.runtime_epoch;
    if (epoch !== undefined) await client.request("session.terminate", { command_id: uuidv7(), session_id, runtime_epoch: epoch, grace_ms: 2_000 });
  }
}

const result = {};
/** The worktree the agent runs in, from its launch trace or the store. */
async function facts(session_id, cwd) {
  if (cwd !== null) return cwd;
  const s = (await call("session.list", { task_id: task.task_id })).sessions.find((v) => v.session_id === session_id);
  return s?.cwd ?? repo.primary;
}
try {
  // The app's usual permission modes, so no dialog stops a turn.
  const changes = { "permissions.claude": "bypass", "permissions.codex": "auto", "permissions.kimi": "auto" };
  await call("settings.update", { command_id: uuidv7(), changes });
  LAUNCH.codex.start_args = [LAUNCH.codex.start_args[0].replace("noise.png in this folder", noise)];
  await Promise.all(providers.map(async (p) => { result[p] = await run(p).catch((e) => `FAIL: ${e.message}`); }));
} finally {
  await sleep(3_000);
  client.close();
  daemon.stop();
  await daemon.stopped;
  for (const pid of hosts) { try { process.kill(pid, "SIGKILL"); } catch {} }
  writeFileSync(join(root, "traces.jsonl"), traces.map((e) => JSON.stringify(e)).join("\n"));
}
for (const p of providers) log(`RESULT ${p}: ${result[p]}`);
process.exit(providers.every((p) => result[p] === "PASS") ? 0 : 1);
