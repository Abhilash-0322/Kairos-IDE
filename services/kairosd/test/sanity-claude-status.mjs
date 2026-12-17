// KAI-105 live sanity run (not part of the suite): a throwaway kairosd and PTY host launch the REAL
// installed Claude Code through the claude adapter, and the script drives it through a prompt, a
// tool call that needs approval, an approval, a turn end, an Esc during a tool, and an Esc while the
// model streams. It records every StatusView change (state, source, channel, corroboration) and the
// time from each keypress to the status change, plus every observation kairosd recorded.
// Run: KAIROS_PTY_BIN=<release kairos-pty> node services/kairosd/test/sanity-claude-status.mjs [out.json]
// It uses the user's own Claude login and a small model; it never edits ~/.claude.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { socketPath } from "./helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

const out = process.argv[2] ?? null;
const MODEL = process.env.KAIROS_SANITY_MODEL ?? "claude-haiku-4-5";
assert.ok(process.env.KAIROS_PTY_BIN, "set KAIROS_PTY_BIN to a release kairos-pty");
// The scratch repository lives under KAIROS_SANITY_ROOT when set (default: the temp folder).
const root = process.env.KAIROS_SANITY_ROOT ?? null;
const files = root === null ? scratch("kairos-claude-sanity-") : (() => { const dir = mkdtempSync(join(root, "claude-sanity-")); return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }; })();
const repo = makeRepo(files.dir);
const support = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "cs-"));
const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
const project = await store.run("project.create", { name: "Claude status sanity" });
const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "sanity", common_dir: repo.commonDir, primary_path: repo.primary } });
const task = await store.run("task.create", { project_id: project.project_id, title: "Claude status sanity" });
await store.close({ keep: true });

const schema = migrationsWithPending();
const traces = [];
let hostPid = null;
const daemon = await startDaemon({ support, supportOverridden: true, version: "sanity", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir,
  echo: (line) => { const e = JSON.parse(line); traces.push(e); if (e.event === "host.start") hostPid = e.pid; } });
let screen = "";
let rawHead = "";
const client = await ksp.KspClient.connect(socketPath(support), { strict: true, onBinary: (frame) => { const text = Buffer.from(frame.payload).toString("utf8"); if (rawHead.length < 6000) rawHead += text; screen = (screen + text).slice(-200_000); } });
assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] })).ok, true);
const call = async (type, body) => { const r = await client.request(type, body); if (!r.ok) throw new Error(`${type}: ${JSON.stringify(r.error)}`); return r.body; };
// Strips terminal escape sequences to read Claude's screen as text; the control characters are the point.
// oxlint-disable-next-line no-control-regex
const plain = () => screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[\]P^_][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b./g, "");

const timeline = [];
const marks = [];
let last = null;
let agentId = null;
let stop = false;
const t0 = Date.now();
async function watchStatus() {
  while (!stop) {
    const r = await client.request("agent.get", { agent_id: agentId }).catch(() => null);
    const s = r?.ok ? r.body.agent.status : null;
    const tuple = s === null ? null : [s.state, s.source, s.channel, s.activity, s.corroboration, s.stale].join("|");
    if (tuple !== last) {
      last = tuple;
      timeline.push({ at_ms: Date.now() - t0, state: s?.state ?? null, source: s?.source ?? null, channel: s?.channel ?? null, activity: s?.activity ?? null, corroboration: s?.corroboration ?? null, stale: s?.stale ?? null, provider_state: s?.provider_state ?? null });
    }
    await sleep(25);
  }
}
const state = () => timeline.at(-1)?.state ?? null;
async function waitState(want, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (want.includes(state())) return Date.now() - t0;
    if (["sleeping", "failed", "cancelled"].includes(state())) throw new Error(`the agent ended (${state()}) while waiting for ${label}`);
    await sleep(10);
  }
  console.log(`!! ${label}: still ${state()} after ${ms} ms`);
  return null;
}
async function waitScreen(pattern, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pattern.test(plain())) return true; await sleep(50); }
  return false;
}

let seq = 0;
let key;
let leaseGen;
const type = (text) => { seq += 1; client.input(key, seq, leaseGen, text); };
async function prompt(text) {
  for (const ch of text) { type(ch); await sleep(4); }
  await sleep(150);
  const at = Date.now() - t0;
  type("\r");
  return at;
}
const mark = (label, at, changedAt) => { marks.push({ label, keypress_ms: at, status_ms: changedAt, latency_ms: changedAt === null ? null : changedAt - at }); console.log(`-- ${label}: ${changedAt === null ? "no change" : `${changedAt - at} ms`} -> ${state()}`); };

let failed = null;
try {
  const created = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "claude",
    provider_options: { argv: ["--model", MODEL, "--permission-mode", "default", "--allowedTools", "Bash(ping:*)"] }, cols: 120, rows: 40 });
  key = { session_id: created.session_id, runtime_epoch: created.runtime_epoch };
  agentId = created.agent_id;
  await call("session.attach", { ...key, after_seq: null, view_id: "claude-sanity" });
  leaseGen = (await call("lease.acquire", { ...key, view_id: "claude-sanity", takeover: false })).lease_gen;
  void watchStatus();
  const launch = traces.find((e) => e.event === "launch.claude_hooks_off");
  if (launch) console.log("!! hooks off:", launch);

  // A new worktree is a new folder to Claude: accept its trust dialog when it shows one.
  // Claude 2.1.332 selects "No, exit" by default: move down to "Yes, I trust this folder" first.
  if (await waitScreen(/trust\s*this\s*folder/i, 15_000)) {
    await sleep(2_000); // the dialog takes keys only once its input handler is up
    type("\x1b[B");
    await sleep(1_000);
    type("\r");
  }
  await waitScreen(/for\s*shortcuts|Try\s*"/i, 20_000);
  await sleep(1_000);

  // 1. Prompt -> running; Bash needs approval -> waiting_approval.
  let at = await prompt("Use the Bash tool to run exactly: curl -sI https://example.com -o /dev/null -w %{http_code}   Then reply with the single word done.");
  mark("prompt -> running", at, await waitState(["running"], 15_000, "prompt"));
  const ask = await waitState(["waiting_approval"], 45_000, "approval prompt");
  mark("prompt -> waiting_approval (PermissionRequest)", at, ask);
  await waitScreen(/Do\s*you\s*want|proceed\?/i, 10_000);
  await sleep(500);
  // 2. Approve -> running -> turn end -> waiting_input.
  at = Date.now() - t0;
  type("\r");
  mark("approve -> running", at, await waitState(["running"], 15_000, "approve"));
  mark("approve -> turn end waiting_input (Stop)", at, await waitState(["waiting_input"], 90_000, "turn end"));
  await sleep(3_000);

  // 3. Esc while a tool runs -> PostToolUseFailure is_interrupt.
  at = await prompt("Use the Bash tool in the foreground, never in the background, to run exactly: ping -c 40 127.0.0.1   Do not reply until it finishes.");
  mark("prompt 2 -> running", at, await waitState(["running"], 15_000, "prompt 2"));
  const approval2 = await waitState(["waiting_approval"], 20_000, "approval 2");
  if (approval2 !== null) { await waitScreen(/Do\s*you\s*want|proceed\?/i, 10_000); await sleep(800); type("\r"); await waitState(["running"], 10_000, "approve 2"); }
  await sleep(4_000);
  at = Date.now() - t0;
  type("\x1b");
  mark("Esc during tool -> waiting_input", at, await waitState(["waiting_input"], 130_000, "esc during tool"));
  await sleep(3_000);

  // 4. Esc while the model streams text (no tool): only the transcript sees it.
  at = await prompt("Write a 600-word story about a lighthouse keeper. No tools.");
  mark("prompt 3 -> running", at, await waitState(["running"], 15_000, "prompt 3"));
  await waitScreen(/lighthouse|keeper/i, 30_000);
  await sleep(1_500);
  at = Date.now() - t0;
  type("\x1b");
  mark("Esc while streaming -> waiting_input", at, await waitState(["waiting_input"], 130_000, "esc while streaming"));
  await sleep(2_000);
} catch (error) {
  failed = error;
} finally {
  stop = true;
  await sleep(100);
  if (key) await client.request("session.terminate", { ...key, command_id: uuidv7() }).catch(() => null);
  await sleep(1_500);
  client.close();
  daemon.stop();
  await daemon.stopped;
  if (hostPid !== null) { try { process.kill(hostPid, "SIGTERM"); } catch { /* gone */ } }
  let obs = [];
  let launchRuntime = null;
  try {
    const s2 = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
    try {
      launchRuntime = (await s2.all("SELECT json_extract(recovery_payload,'$.launch.runtime') AS runtime, json_extract(recovery_payload,'$.launch.notices') AS notices FROM operations WHERE kind = 'session.spawn'"))[0] ?? null;
      obs = (await s2.all("SELECT source, observed_at, json_extract(payload_json,'$.received_at') AS received_at, json_extract(payload_json,'$.channel') AS channel, json_extract(payload_json,'$.state') AS state, json_extract(payload_json,'$.provider_state') AS provider_state FROM observations WHERE agent_id = ? ORDER BY observed_at", agentId))
        .map((o) => ({ ...o, at_ms: o.observed_at - t0, delivery_ms: o.received_at === null ? null : o.received_at - o.observed_at }));
    } finally { await s2.close({ keep: true }); }
  } catch (error) { obs = [{ error: String(error) }]; }
  const result = { model: MODEL, launch_runtime: launchRuntime, hook_traces: traces.filter((e) => /hook|auth|token|observation|claude/.test(e.event)).slice(0, 40), screen_tail: plain().slice(-4000), raw_head: JSON.stringify(rawHead), marks, timeline, observations: obs, traces: traces.filter((e) => /launch\.|status\./.test(e.event)).slice(0, 60), failed: failed === null ? null : String(failed.stack ?? failed) };
  if (out !== null) writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ marks, timeline }, null, 1));
  schema.cleanup();
  rmSync(support, { recursive: true, force: true });
  files.cleanup();
  if (failed !== null) { console.error(failed); process.exitCode = 1; }
}
