// M15-C4 live driver: reattach is exactly once and keeps input. Runs against a
// probe dev app pointed at a throwaway kairosd (throwaway-kairosd.mjs).
//
//   KAIROS_SUPPORT=<support> node apps/desktop/test/live/m15-c4-reattach.mjs \
//     --tick <json {agent, session_id}> --recorder <json {agent, session_id, received}> \
//     --kairosd-label <launchd label> --host-label <launchd label> --phase faults|relaunch --out <json>
//
// Phase "faults" (one app run): 20 trials each of resync, seq gap, connection
// drop (bridge-injected, probe builds only), kairosd restart (launchctl
// kickstart -k on the throwaway unit), and 20 drops with unacknowledged input
// on a recorder. Then the generic Relaunch path through session.resume: the
// host is killed so the agent keeps its runtime, and Relaunch in the pane must
// resume the same session with a new runtime_epoch.
// Phase "relaunch": 20 app relaunches, one per invocation of this phase after
// the app has come up (the caller restarts the app between invocations).
//
// After each reattach: the live grid equals the model's at the same seq, the
// ticking session's visible lines are consecutive (0 skipped, 0 doubled), the
// view holds input again with no click and no held/taken message, and resync
// and gap trials send 0 lease.acquire.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ksp } from "@kairos/ksp";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { createEngineTerminal } from "@kairos/terminal-state/testing";
import { captureGrid, compareGrids } from "../../dist/renderer/probe-grid.js";

const { values } = parseArgs({ options: { tick: { type: "string" }, recorder: { type: "string" }, "kairosd-label": { type: "string" }, "host-label": { type: "string" }, phase: { type: "string", default: "faults" }, touch: { type: "string" }, trials: { type: "string", default: "20" }, out: { type: "string" } } });
const support = process.env.KAIROS_SUPPORT;
if (!values.tick || !values.out || !support) { console.error("usage: see header"); process.exit(2); }
const tick = JSON.parse(values.tick);
const recorder = values.recorder ? JSON.parse(values.recorder) : null;
const trials = Number(values.trials);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stderr.write(`m15-c4: ${line}\n`);
const domain = `gui/${process.getuid()}`;

async function probe(command) {
  const res = await fetch("http://localhost:5173/__kairos_probe", { method: "POST", body: JSON.stringify(command) });
  const body = await res.json();
  if (!res.ok) throw new Error(`probe ${command.op}: ${JSON.stringify(body)}`);
  return body;
}
async function until(what, check, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}
const leaseAcquires = async () => (await probe({ op: "sent" })).sentKinds["req:lease.acquire"] ?? 0;

async function modelGrid(sessionId, epoch) {
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
  const chunks = new Map();
  const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), {
    timeoutMs: 10_000, onEvent: () => {},
    onBinary: (frame) => { if (frame.binType === ksp.BIN.snapshot_chunk) chunks.set(frame.position, new Uint8Array(frame.payload)); },
  });
  try {
    const hello = await client.hello({ token, role: "desktop", capabilities: ["terminal.stream"], client: { name: "kai-056-m15-c4", version: "0" } });
    if (!hello.ok) throw new Error(`hello: ${hello.error.code}`);
    const attach = await client.request("session.attach", { session_id: sessionId, runtime_epoch: epoch, after_seq: null, view_id: randomUUID() });
    if (!attach.ok) throw new Error(`attach: ${attach.error.code}`);
    const meta = attach.body.snapshot;
    await until("snapshot chunks", () => chunks.size >= meta.chunks, 10_000);
    const payload = new Uint8Array(meta.bytes);
    let at = 0;
    for (let i = 0; i < meta.chunks; i += 1) { payload.set(chunks.get(i), at); at += chunks.get(i).length; }
    const term = createEngineTerminal({ cols: meta.cols, rows: meta.rows, scrollback: 10_000 });
    await createClientBinding(term).install({ meta, payload }, { cols: meta.cols, rows: meta.rows });
    return { seq: meta.seq, grid: captureGrid(term) };
  } finally { client.close(); }
}

async function openView(agent) {
  await probe({ op: "click", selector: "button[data-command=close-view]" });
  await sleep(200);
  const clicked = await probe({ op: "click", selector: `.agent-row[data-agent-id="${agent}"]` });
  if (!clicked.clicked) throw new Error(`agent row ${agent} not found`);
  await until("terminal ready", async () => (await probe({ op: "terminal" })).ready === true);
  await until("lease held", async () => (await probe({ op: "terminal" })).leaseHeld === true);
}

/** Visible tick lines must be consecutive: no skipped and no doubled output. */
function tickContinuity(grid) {
  const ticks = grid.lines.map((l) => l.map((c) => c.chars || " ").join("").trim()).map((t) => /^tick (\d{6})$/.exec(t)).filter(Boolean).map((m) => Number(m[1]));
  let skipped = 0; let doubled = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    if (ticks[i] === ticks[i - 1]) doubled += 1;
    else if (ticks[i] !== ticks[i - 1] + 1) skipped += 1;
  }
  return { lines: ticks.length, first: ticks[0] ?? null, last: ticks.at(-1) ?? null, skipped, doubled };
}

async function compareNow(sessionId, epoch) {
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const app = await probe({ op: "grid" });
    const model = await modelGrid(sessionId, epoch);
    if (model.seq === app.appliedSeq) return { seq: model.seq, attempt, mismatches: compareGrids(model.grid, app.grid), continuity: tickContinuity(app.grid) };
    await sleep(80);
  }
  return { seq: null, mismatches: ["no common seq in 12 attempts"], continuity: null };
}

async function afterReattach(kind, before) {
  const attached = await until(`${kind}: new attach`, async () => {
    const { log: entries } = await probe({ op: "portlog" });
    before.log.push(...entries);
    return before.log.find((m) => m.kind === "attached") ?? null;
  }, 30_000);
  await until(`${kind}: ready`, async () => (await probe({ op: "terminal" })).ready === true, 30_000);
  const held = await until(`${kind}: lease held again`, async () => (await probe({ op: "terminal" })).leaseHeld === true, 15_000).catch(() => false);
  const report = await probe({ op: "report" });
  const compared = await compareNow(tick.session_id, tick.epoch ?? 1);
  return {
    kind,
    mode: attached.mode,
    grid_equal: compared.mismatches.length === 0,
    mismatches: compared.mismatches.slice(0, 5),
    continuity: compared.continuity,
    lease_held_without_click: held === true,
    held_or_taken_message: /held by another client|taken by another client/.test(report.text),
    lease_acquires: (await leaseAcquires()) - before.acquires,
  };
}

const result = { phase: values.phase, started_at: new Date().toISOString(), trials: [] };

if (values.phase === "faults") {
  await openView(tick.agent);
  await sleep(1_500);
  await probe({ op: "portlog" });
  for (const kind of ["resync", "gap", "drop", "restart"]) {
    for (let i = 0; i < trials; i += 1) {
      const before = { log: [], acquires: await leaseAcquires() };
      await probe({ op: "portlog" });
      if (kind === "restart") {
        const kick = spawnSync("launchctl", ["kickstart", "-k", `${domain}/${values["kairosd-label"]}`], { encoding: "utf8" });
        if (kick.status !== 0) throw new Error(`kickstart: ${kick.stderr}`);
      } else {
        await probe({ op: "fault", kind });
      }
      const trial = await afterReattach(kind, before);
      result.trials.push({ ...trial, i: i + 1 });
      log(`${kind} #${i + 1}: ${JSON.stringify(trial)}`);
      await sleep(kind === "restart" ? 1_500 : 700);
    }
  }

  // Unacknowledged input at a drop is discarded with the notice and resent 0 times.
  if (recorder !== null) {
    await openView(recorder.agent);
    const drops = [];
    const alphabet = "abcdefghijklmnopqrstuvwxyz";
    for (let i = 0; i < trials; i += 1) {
      const bytesBefore = existsSync(recorder.received) ? readFileSync(recorder.received).length : 0;
      const typed = Array.from({ length: 2_000 }, (_, k) => alphabet[(k + i) % 26]).join("");
      await probe({ op: "portlog" });
      await probe({ op: "keys", text: typed });
      await probe({ op: "fault", kind: "drop" });
      const notice = await until("dropped-input notice", async () => /Some input may not have reached the agent/.test((await probe({ op: "report" })).text), 5_000).catch(() => false);
      const { log: entries } = await probe({ op: "portlog" });
      const closed = entries.find((m) => m.kind === "closed");
      await until("lease held again", async () => (await probe({ op: "terminal" })).leaseHeld === true, 15_000).catch(() => false);
      await sleep(2_000);
      const got = readFileSync(recorder.received).subarray(bytesBefore).toString("latin1");
      drops.push({ i: i + 1, typed: typed.length, received: got.length, prefix: typed.startsWith(got), input_dropped: closed?.input_dropped === true, notice: notice === true });
      log(`input drop #${i + 1}: ${JSON.stringify(drops.at(-1))}`);
    }
    result.input_drops = drops;
  }

  // Generic Relaunch through session.resume: the agent keeps its runtime after a host loss.
  if (values["host-label"]) {
    await openView(tick.agent);
    spawnSync("launchctl", ["kill", "SIGKILL", `${domain}/${values["host-label"]}`]);
    const shown = await until("Relaunch offered", async () => (await probe({ op: "report" })).buttons.includes("Relaunch (fresh conversation)"), 30_000).catch(() => false);
    await probe({ op: "portlog" });
    const sentBefore = (await probe({ op: "sent" })).sentKinds;
    await probe({ op: "click", selector: ".pane button", text: "Relaunch" });
    const ready = await until("relaunched terminal", async () => { const t = await probe({ op: "terminal" }); return t.ready === true && t.key?.runtime_epoch > 1 ? t : null; }, 30_000).catch(() => null);
    const sentAfter = (await probe({ op: "sent" })).sentKinds;
    result.generic_resume_relaunch = {
      relaunch_offered: shown === true,
      session_resume_sent: (sentAfter["req:session.resume"] ?? 0) - (sentBefore["req:session.resume"] ?? 0),
      session_create_sent: (sentAfter["req:session.create"] ?? 0) - (sentBefore["req:session.create"] ?? 0),
      key: ready?.key ?? null,
      same_session: ready?.key?.session_id === tick.session_id,
    };
    log(`generic relaunch: ${JSON.stringify(result.generic_resume_relaunch)}`);
  }
} else {
  // App relaunch: tauri dev rebuilds and restarts the app process when a
  // src-tauri file changes, while Vite keeps serving. Each trial is a new
  // process that must reopen the stored agent and reattach (M15 section 5.4).
  const appPid = () => spawnSync("pgrep", ["-f", "cargo-target-tauri/debug/kairos-desktop"], { encoding: "utf8" }).stdout.trim().split("\n")[0] ?? "";
  await openView(tick.agent);
  for (let i = 0; i < trials; i += 1) {
    const pidBefore = appPid();
    spawnSync("touch", [values.touch]);
    await until("app process replaced", () => { const pid = appPid(); return pid !== "" && pid !== pidBefore ? pid : null; }, 180_000);
    await until("new page answers", async () => { try { return (await probe({ op: "report" })) !== null; } catch { return false; } }, 60_000);
    const before = { log: [], acquires: await leaseAcquires() };
    const trial = await afterReattach("relaunch", before).catch((error) => ({ kind: "relaunch", error: error.message }));
    result.trials.push({ ...trial, i: i + 1, pid_before: pidBefore, pid_after: appPid() });
    log(`relaunch #${i + 1}: ${JSON.stringify(result.trials.at(-1))}`);
  }
}

result.finished_at = new Date().toISOString();
writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
const ok = (t) => t.grid_equal && t.continuity && t.continuity.skipped === 0 && t.continuity.doubled === 0 && t.lease_held_without_click && !t.held_or_taken_message
  && (t.kind === "resync" || t.kind === "gap" ? t.lease_acquires === 0 : true);
const byKind = {};
for (const t of result.trials) { byKind[t.kind] ??= { pass: 0, total: 0 }; byKind[t.kind].total += 1; if (ok(t)) byKind[t.kind].pass += 1; }
console.log(JSON.stringify({ byKind, input_drops: result.input_drops ? { total: result.input_drops.length, discarded_with_notice: result.input_drops.filter((d) => d.received < d.typed && d.input_dropped && d.notice).length, resent: result.input_drops.filter((d) => !d.prefix).length } : null, generic_resume_relaunch: result.generic_resume_relaunch ?? null }));
