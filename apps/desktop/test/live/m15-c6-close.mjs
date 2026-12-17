// M15-C6 live driver: closing the view or the app spares agents and frees the
// lease. Run it as ONE heavy job (it builds and launches the app itself):
//
//   pnpm run heavy --label "KAI-056 M15-C6" -- node apps/desktop/test/live/m15-c6-close.mjs \
//     --support <throwaway support> --hb <json {agent, session_id, hb, pid}> --tick <json {agent, session_id}> \
//     --task <task_id> --out <json> [--trials 10]
//
// It starts the probe Vite server, then `tauri dev` (touch step first) with no
// beforeDevCommand, so the server outlives every app exit; later launches run
// tauri dev again (no touch, so cargo only relaunches). Trials, 10 each: view close, app quit (SIGTERM),
// app SIGKILL, renderer crash (SIGKILL to the WebContent process that appeared
// when the app launched). The app holds the lease on the tick agent. After each: the heartbeat agent's PID and
// runtime_epoch are unchanged, its heartbeat gap is at or under 1 s (M1-C2),
// a lease.acquire with takeover: false succeeds, and after the view reopens or
// the app relaunches the tick agent's grid equals the model at the same seq.
// Then 10 agents exit while the app is closed; on relaunch each pane must show
// its StatusView and M15 section 5.5's message.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ksp } from "@kairos/ksp";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { createEngineTerminal } from "@kairos/terminal-state/testing";
import { captureGrid, compareGrids } from "../../dist/renderer/probe-grid.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const desktop = join(repo, "apps", "desktop");
const { values } = parseArgs({ options: { "kairosd-label": { type: "string" }, support: { type: "string" }, hb: { type: "string" }, tick: { type: "string" }, task: { type: "string" }, out: { type: "string" }, trials: { type: "string", default: "10" }, "probe-out": { type: "string" } } });
const support = values.support;
const hb = JSON.parse(values.hb);
const tick = JSON.parse(values.tick);
const trials = Number(values.trials);
const targetDir = process.env.CARGO_TARGET_DIR ?? join(process.env.HOME, "Library", "Caches", "kairos", "cargo-target-tauri");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stderr.write(`m15-c6: ${new Date().toISOString().slice(11, 19)} ${line}\n`);
const env = { ...process.env, KAIROS_SUPPORT: support, CARGO_TARGET_DIR: targetDir, ...(values["probe-out"] ? { KAIROS_PROBE_OUT: values["probe-out"] } : {}) };
const WINDOW = { label: "workbench", title: "Kairos", width: 1280, height: 800, minWidth: 640, minHeight: 400, visible: false, create: false, backgroundThrottling: "disabled" };

async function probe(command, ms = 10_000) {
  const res = await fetch("http://localhost:5173/__kairos_probe", { method: "POST", body: JSON.stringify(command), signal: AbortSignal.timeout(ms + 2_000) });
  const body = await res.json();
  if (!res.ok) throw new Error(`probe ${command.op}: ${JSON.stringify(body)}`);
  return body;
}
async function until(what, check, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
const webContentPids = () => new Set(spawnSync("pgrep", ["-f", "com.apple.WebKit.WebContent"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean));
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };

// --- KSP helpers on the throwaway kairosd -----------------------------------
async function kspClient(capabilities, handlers = {}) {
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
  const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), { timeoutMs: 10_000, onEvent: () => {}, ...handlers });
  const hello = await client.hello({ token, role: "desktop", capabilities, client: { name: "kai-056-m15-c6", version: "0" } });
  if (!hello.ok) { client.close(); throw new Error(`hello: ${hello.error.code}`); }
  return client;
}
async function sessionRow(sessionId) {
  const c = await kspClient([]);
  try {
    const r = await c.request("session.list", { cursor: null, limit: 200 });
    return (r.body.sessions ?? []).filter((s) => s.session_id === sessionId).sort((a, b) => b.runtime_epoch - a.runtime_epoch)[0] ?? null;
  } finally { c.close(); }
}
/**
 * KAI-075's questions when kairosd refuses every lease (E_LEASE_HELD with no live holder):
 * does takeover: true recover it, and does a kairosd restart clear it? Each step timestamped.
 */
async function staleLeaseProbe(sessionId, epoch) {
  const at = () => new Date().toISOString();
  const steps = [];
  steps.push({ at: at(), step: "takeover:false", ...(await cliLease(sessionId, epoch)) });
  steps.push({ at: at(), step: "takeover:true", ...(await cliLease(sessionId, epoch, true)) });
  steps.push({ at: at(), step: "takeover:false after takeover:true released", ...(await cliLease(sessionId, epoch)) });
  if (values["kairosd-label"]) {
    const kick = spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/${values["kairosd-label"]}`], { encoding: "utf8" });
    steps.push({ at: at(), step: "launchctl kickstart -k kairosd", ok: kick.status === 0 });
    await until("kairosd ready after restart", async () => { const c = await kspClient([]); c.close(); return true; }, 30_000).catch(() => null);
    steps.push({ at: at(), step: "takeover:false after kairosd restart", ...(await cliLease(sessionId, epoch)) });
  }
  log(`stale lease probe: ${JSON.stringify(steps)}`);
  return steps;
}

/** A CLI-style lease.acquire with takeover: false on a fresh terminal connection; the lease ends with the connection. */
async function cliLease(sessionId, epoch, takeover = false) {
  const c = await kspClient(["terminal.stream"]);
  try {
    const viewId = randomUUID();
    const attach = await c.request("session.attach", { session_id: sessionId, runtime_epoch: epoch, after_seq: null, view_id: viewId });
    if (!attach.ok) return { ok: false, code: attach.error.code };
    const lease = await c.request("lease.acquire", { session_id: sessionId, runtime_epoch: epoch, view_id: viewId, takeover });
    return lease.ok ? { ok: true, lease_gen: lease.body.lease_gen } : { ok: false, code: lease.error.code };
  } finally { c.close(); }
}
async function modelGrid(sessionId, epoch) {
  const chunks = new Map();
  const c = await kspClient(["terminal.stream"], { onBinary: (f) => { if (f.binType === ksp.BIN.snapshot_chunk) chunks.set(f.position, new Uint8Array(f.payload)); } });
  try {
    const attach = await c.request("session.attach", { session_id: sessionId, runtime_epoch: epoch, after_seq: null, view_id: randomUUID() });
    if (!attach.ok) throw new Error(`attach: ${attach.error.code}`);
    const meta = attach.body.snapshot;
    await until("snapshot chunks", async () => chunks.size >= meta.chunks, 10_000);
    const payload = new Uint8Array(meta.bytes);
    let at = 0;
    for (let i = 0; i < meta.chunks; i += 1) { payload.set(chunks.get(i), at); at += chunks.get(i).length; }
    const term = createEngineTerminal({ cols: meta.cols, rows: meta.rows, scrollback: 10_000 });
    await createClientBinding(term).install({ meta, payload }, { cols: meta.cols, rows: meta.rows });
    return { seq: meta.seq, grid: captureGrid(term) };
  } finally { c.close(); }
}
async function fidelity() {
  const ready = await until("tick view ready", async () => (await probe({ op: "terminal" })).ready === true, 30_000).then(() => true, () => false);
  if (!ready) {
    // Record why, then go on with the next trial.
    const report = await probe({ op: "report" }).catch((e) => ({ text: String(e) }));
    const terminal = await probe({ op: "terminal" }).catch((e) => ({ error: String(e) }));
    const port = await probe({ op: "portlog" }).catch(() => ({ log: [] }));
    const sent = await probe({ op: "sent" }).catch(() => ({}));
    delete terminal.grid;
    const notReady = { pane: report.text?.slice(report.text.indexOf("Close view"), report.text.indexOf("Close view") + 400), terminal, port: port.log.slice(-8), sent: sent.sentKinds };
    // A user would reopen the view: record the first attempt, then check once more after a reopen.
    await openAgent(tick.agent);
    const again = await until("tick view ready after reopen", async () => (await probe({ op: "terminal" })).ready === true, 30_000).then(() => true, () => false);
    if (!again) return { equal: false, seq: null, not_ready: notReady, after_reopen: "not ready" };
    const second = await compareAtSameSeq();
    return { ...second, first_attempt_not_ready: notReady, after_reopen: second.equal ? "equal" : "not equal" };
  }
  return compareAtSameSeq();
}
async function compareAtSameSeq() {
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const app = await probe({ op: "grid" });
    const model = await modelGrid(tick.session_id, 1);
    if (model.seq === app.appliedSeq) return { equal: compareGrids(model.grid, app.grid).length === 0, seq: model.seq };
    await sleep(80);
  }
  return { equal: false, seq: null };
}

// --- The app ------------------------------------------------------------------
let app = null; // { child, pid, webcontent }
let vite = null;
async function startVite() {
  vite = spawn("pnpm", ["exec", "vite", "--config", "test/live/vite.probe.config.mjs"], { cwd: desktop, env, stdio: ["ignore", "ignore", "inherit"], detached: true });
  await until("vite", async () => (await fetch("http://localhost:5173/")).ok, 30_000);
}
async function waitAppUp(before) {
  await until("app answers the probe", async () => (await probe({ op: "report" }, 3_000)) !== null, 180_000);
  const pid = await until("app pid", async () => spawnSync("pgrep", ["-f", "cargo-target-tauri/debug/kairos-desktop"], { encoding: "utf8" }).stdout.trim().split("\n")[0] || null, 30_000);
  const fresh = [...webContentPids()].filter((p) => !before.has(p));
  return { pid, webcontent: fresh.length === 1 ? fresh[0] : null, webcontentCandidates: fresh.length };
}
/** tauri dev with no beforeDevCommand (the probe Vite server outlives app exits). Only the first launch touches src-tauri. */
async function launch({ touch }) {
  if (touch) spawnSync("bash", ["-c", 'find src-tauri -path "*/target" -prune -o -path "*/gen" -prune -o -type f -exec touch {} +'], { cwd: desktop });
  const before = webContentPids();
  const config = JSON.stringify({ build: { beforeDevCommand: "" }, app: { windows: [WINDOW] } });
  const child = spawn("pnpm", ["exec", "tauri", "dev", "--config", config], { cwd: desktop, env, stdio: ["ignore", "ignore", "inherit"], detached: true });
  app = { child, ...(await waitAppUp(before)) };
}
async function firstLaunch() {
  await launch({ touch: true });
  log(`first launch pid ${app.pid}, webcontent ${app.webcontent}`);
}
/** Inside this heavy job cargo finds this tree's artifacts unchanged, so tauri dev only relaunches the app. */
async function relaunch() {
  await launch({ touch: false });
}
async function stopApp(signal) {
  const pid = app.pid;
  if (alive(pid)) process.kill(Number(pid), signal);
  await until("app exited", async () => !alive(pid), 15_000);
  try { process.kill(-app.child.pid, "SIGTERM"); } catch { /* tauri dev already gone */ }
  app = null;
}

async function openAgent(agentId) {
  await probe({ op: "click", selector: "button[data-command=close-view]" });
  await sleep(200);
  // After a relaunch the list may still be loading: wait for the row (the click is the user action).
  await until(`agent row ${agentId}`, async () => (await probe({ op: "click", selector: `.agent-row[data-agent-id="${agentId}"]` })).clicked === true, 30_000);
}

/** The heartbeat agent survived the event: same PID and epoch, heartbeat gap <= 1 s across [t0 - 1 s, now]. */
async function spared(t0, pidBefore, epochBefore) {
  await sleep(1_500);
  const stamps = readFileSync(hb.hb, "utf8").trim().split("\n").map(Number).filter((t) => t >= t0 - 1_000);
  let gap = 0;
  for (let i = 1; i < stamps.length; i += 1) gap = Math.max(gap, stamps[i] - stamps[i - 1]);
  const row = await sessionRow(hb.session_id);
  const pidNow = readFileSync(hb.pid, "utf8").trim();
  return { pid_unchanged: pidNow === pidBefore && alive(pidNow), epoch_unchanged: row?.runtime_epoch === epochBefore && row?.state === "running", heartbeat_gap_ms: gap, gap_ok: gap <= 1_000 };
}

const result = { started_at: new Date().toISOString(), trials: [], exit_while_closed: [], stale_lease_probes: [] };
const finish = (code) => {
  result.finished_at = new Date().toISOString();
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  try { if (app) process.kill(Number(app.pid), "SIGTERM"); } catch { /* gone */ }
  try { if (app?.child) process.kill(-app.child.pid, "SIGTERM"); } catch { /* gone */ }
  try { if (vite) process.kill(-vite.pid, "SIGTERM"); } catch { /* gone */ }
  process.exit(code);
};
process.on("SIGTERM", () => finish(1));

try {
  await startVite();
  await firstLaunch();
  const pidBefore = readFileSync(hb.pid, "utf8").trim();
  const epochBefore = (await sessionRow(hb.session_id)).runtime_epoch;
  // The app views and holds the lease on the tick agent, so each event must free that lease; the
  // heartbeat agent (M1-C2's 64 KiB per 100 ms workload) runs beside it for the PID, epoch, and gap
  // measures. Viewing the flooding agent itself is M15-C2's row: in run 3 its view resynced on
  // client_window every ~3 s and never took the lease, which that row investigates.
  const tickEpoch = (await sessionRow(tick.session_id)).runtime_epoch;
  for (const kind of ["view_close", "app_quit", "app_sigkill", "renderer_crash"]) {
    for (let i = 0; i < trials; i += 1) {
      await openAgent(tick.agent);
      const held = await until("app holds the tick lease", async () => (await probe({ op: "terminal" })).leaseHeld === true, 20_000).then(() => true, () => false);
      if (!held) {
        await openAgent(tick.agent);
        const again = await until("app holds the tick lease after a reopen", async () => (await probe({ op: "terminal" })).leaseHeld === true, 30_000).then(() => true, () => false);
        if (!again) {
          // kairosd refuses the lease with no live holder: record KAI-075's checks, then reopen and go on.
          result.stale_lease_probes.push({ before: `${kind} #${i + 1}`, steps: await staleLeaseProbe(tick.session_id, tickEpoch) });
          await until("app reconnects after the probe", async () => (await probe({ op: "report" }, 3_000)) !== null, 60_000);
          await openAgent(tick.agent);
          await until("app holds the tick lease after the probe", async () => (await probe({ op: "terminal" })).leaseHeld === true, 60_000);
        }
      }
      const t0 = Date.now();
      const trial = { kind, i: i + 1 };
      if (kind === "view_close") {
        await probe({ op: "click", selector: "button[data-command=close-view]" });
      } else if (kind === "app_quit" || kind === "app_sigkill") {
        await stopApp(kind === "app_quit" ? "SIGTERM" : "SIGKILL");
      } else {
        trial.webcontent = app.webcontent;
        trial.webcontent_candidates = app.webcontentCandidates;
        if (app.webcontent === null) throw new Error(`cannot tell the app's WebContent process (${app.webcontentCandidates} new candidates)`);
        process.kill(Number(app.webcontent), "SIGKILL");
      }
      Object.assign(trial, await spared(t0, pidBefore, epochBefore));
      trial.lease = await until("CLI lease with takeover:false", async () => { const l = await cliLease(tick.session_id, tickEpoch); return l.ok ? l : null; }, 10_000).catch(async () => cliLease(tick.session_id, tickEpoch));
      trial.lease_ms = Date.now() - t0;
      if (!trial.lease.ok && trial.lease.code === "E_LEASE_HELD" && result.stale_lease_probes.length < 3) {
        result.stale_lease_probes.push({ before: `after ${kind} #${i + 1}`, steps: await staleLeaseProbe(tick.session_id, tickEpoch) });
      }
      if (kind === "renderer_crash") {
        trial.webview_recovered = await until("webview answers after crash", async () => (await probe({ op: "report" }, 2_000)) !== null, 10_000).then(() => true, () => false);
        await stopApp("SIGKILL");
      }
      if (app === null) await relaunch();
      await openAgent(tick.agent);
      trial.fidelity = await fidelity();
      result.trials.push(trial);
      log(`${kind} #${i + 1}: ${JSON.stringify(trial)}`);
    }
  }

  // Agents that exit while the app is closed show their StatusView and the section 5.5 message.
  for (let i = 0; i < trials; i += 1) {
    const created = spawnSync(process.execPath, [join(repo, "apps", "cli", "dist", "main.js"), "session", "create", "--task", values.task, "--provider", "generic", "--cols", "100", "--rows", "30", "--json", "--", "/bin/sh", "-c", `echo exit-while-closed-${i + 1}; sleep 600`], { encoding: "utf8", env });
    const body = JSON.parse(created.stdout).response.body;
    await sleep(800);
    await probe({ op: "reload" });
    await until("reloaded", async () => (await probe({ op: "report" }, 2_000)).text.includes("Launch"), 20_000);
    await openAgent(body.agent_id);
    await until("view ready", async () => (await probe({ op: "terminal" })).ready === true, 20_000);
    await stopApp("SIGTERM");
    const term = spawnSync(process.execPath, [join(repo, "apps", "cli", "dist", "main.js"), "session", "terminate", body.session_id, "--epoch", "1", "--json"], { encoding: "utf8", env });
    await until("session ended", async () => (await sessionRow(body.session_id))?.state !== "running", 15_000).catch(() => null);
    await relaunch();
    const pane = await until("pane shows the ended agent", async () => {
      const r = await probe({ op: "report" });
      const text = r.text.slice(r.text.indexOf("Close view"));
      return /cancelled|ended|exited/.test(text) && /Terminal ended; output not retained in Phase 1|Session ended; the last screen is frozen/.test(text) ? text : null;
    }, 30_000).catch(async () => { const r = await probe({ op: "report" }); return `NOT MATCHED: ${r.text.slice(r.text.indexOf("Close view"), r.text.indexOf("Close view") + 300)}`; });
    const entry = { i: i + 1, agent: body.agent_id, session: body.session_id, terminated: JSON.parse(term.stdout).status, status_and_message: !pane.startsWith("NOT MATCHED"), pane: pane.slice(0, 240) };
    result.exit_while_closed.push(entry);
    log(`exit-while-closed #${i + 1}: ${JSON.stringify(entry)}`);
  }
  await openAgent(tick.agent);
  finish(0);
} catch (error) {
  result.error = error.stack ?? String(error);
  log(`error: ${result.error}`);
  finish(1);
}
