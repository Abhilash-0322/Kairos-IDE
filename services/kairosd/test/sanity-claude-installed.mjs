// KAI-105 sanity run against the INSTALLED kairosd (not part of the suite). The installed `kairos`
// CLI launches a Claude agent (`--provider claude`) in a scratch project; this script then attaches
// over the installed daemon's KSP socket as role cli and checks:
//   1. one prompt and one turn end -> StatusView waiting_input, source hook, corroborated, and
//      wait_reason turn_end (rendered Idle, KAI-105 idle vs question);
//   2. Esc while the reply streams -> waiting_input within about 1 s (the Claude Esc rule);
//   3. an AskUserQuestion -> waiting_input with wait_reason question (rendered Question), still a
//      question after Claude's 60 s idle_prompt reminder; Esc on it then reads turn_end;
//   4. a "Status wrong?" mark (status.feedback, as the app's marker sends it, with the shown view
//      carrying wait_reason and the reason tag in the note) is accepted by the installed daemon;
//   5. a real Bash approval -> waiting_approval (needs approval), still one after Claude's
//      permission_prompt notification (decision D1 dropped that notification's state only).
// It records every StatusView change. It never edits ~/.claude; it ends its session and cancels its task.
// KAIROS_SANITY_SHOTS=<dir> also captures the Kairos window, by its window id only, at the idle and
// question points (never the full screen).
// Run: node services/kairosd/test/sanity-claude-installed.mjs [out.json]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";

const out = process.argv[2] ?? null;
const SHOTS = process.env.KAIROS_SANITY_SHOTS ?? null;
const MODEL = process.env.KAIROS_SANITY_MODEL ?? "claude-haiku-4-5";
const SUPPORT = join(homedir(), "Library", "Application Support", "Kairos");
const KAIROS = process.env.KAIROS_CLI ?? join(homedir(), ".local", "bin", "kairos");
// Mutations print a receipt ({ status, response: { ok, body } }); reads print the body itself.
const cli = (...args) => {
  const split = args.indexOf("--");
  const argv = split === -1 ? [...args, "--json"] : [...args.slice(0, split), "--json", ...args.slice(split)];
  const parsed = JSON.parse(execFileSync(KAIROS, argv, { encoding: "utf8", timeout: 60_000 }));
  if (parsed?.response !== undefined) {
    if (parsed.response.ok !== true) throw new Error(`${args.slice(0, 2).join(" ")}: ${JSON.stringify(parsed.response.error)}`);
    return parsed.response.body;
  }
  return parsed;
};

// A scratch repository and project, so the maintainer's real projects are untouched.
mkdirSync(join(homedir(), "Library", "Caches", "kairos"), { recursive: true });
const repo = mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "kai105-claude-"));
for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=sanity@kairos.local", "-c", "user.name=sanity", "commit", "-q", "--allow-empty", "-m", "init"]]) execFileSync("/usr/bin/git", ["-C", repo, ...args]);
const NAME = "KAI-105 Claude status sanity (installed)";
const existing = (cli("project", "list", "--all").projects ?? []).find((p) => p.name === NAME);
const project = existing ?? cli("project", "create", "--name", NAME);
const projectId = project.project?.project_id ?? project.project_id;
const added = cli("project", "add-repository", projectId, "--path", repo);
const repositoryId = added.repository?.repository_id ?? added.repository_id;
const created = cli("task", "create", "--project", projectId, "--title", "KAI-105 Claude status sanity");
const taskId = created.task?.task_id ?? created.task_id;
const launched = cli("session", "create", "--task", taskId, "--provider", "claude", "--repository", repositoryId, "--cols", "120", "--rows", "40", "--", "--model", MODEL, "--permission-mode", "default");
const session = launched.session ?? launched;
const key = { session_id: session.session_id, runtime_epoch: session.runtime_epoch };
const agentId = session.agent_id;

let screen = "";
const client = await ksp.KspClient.connect(join(SUPPORT, "run", "ksp.sock"), { strict: true, onBinary: (frame) => { screen = (screen + Buffer.from(frame.payload).toString("utf8")).slice(-200_000); } });
assert.equal((await client.hello({ token: readFileSync(join(SUPPORT, "run", "ksp.token"), "utf8").trim(), role: "cli", capabilities: ["terminal.stream", "event.push"] })).ok, true);
const call = async (type, body) => { const r = await client.request(type, body); if (!r.ok) throw new Error(`${type}: ${JSON.stringify(r.error)}`); return r.body; };
// Strips terminal escape sequences to read Claude's screen as text; the control characters are the point.
// oxlint-disable-next-line no-control-regex
const plain = () => screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[\]P^_][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b./g, "");
const waitScreen = async (pattern, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (pattern.test(plain())) return true; await sleep(50); } return false; };

const t0 = Date.now();
const timeline = [];
let last = null;
let lastView = null;
let stop = false;
const latest = () => timeline.at(-1) ?? null;
(async () => {
  while (!stop) {
    const r = await client.request("agent.get", { agent_id: agentId }).catch(() => null);
    const s = r?.ok ? r.body.agent.status : null;
    if (s !== null) lastView = s;
    const tuple = s === null ? null : [s.state, s.source, s.channel, s.corroboration, s.stale, s.wait_reason].join("|");
    if (tuple !== last) {
      last = tuple;
      timeline.push({ at_ms: Date.now() - t0, state: s?.state ?? null, wait_reason: s?.wait_reason ?? null, source: s?.source ?? null, channel: s?.channel ?? null, corroboration: s?.corroboration ?? null, stale: s?.stale ?? null });
    }
    await sleep(25);
  }
})();
const waitFor = async (pred, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const s = latest(); if (s && pred(s)) return Date.now() - t0; if (s && ["sleeping", "failed", "cancelled"].includes(s.state)) throw new Error(`agent ended: ${s.state}`); await sleep(10); } return null; };

// Replay from the first byte: Claude may have drawn its trust dialog before this view attached.
await call("session.attach", { ...key, after_seq: 0, view_id: "kai105-sanity" });
const lease = await call("lease.acquire", { ...key, view_id: "kai105-sanity", takeover: false });
let seq = 0;
const type = (text) => { seq += 1; client.input(key, seq, lease.lease_gen, text); };
const prompt = async (text) => { for (const ch of text) { type(ch); await sleep(4); } await sleep(150); const at = Date.now() - t0; type("\r"); return at; };

/** The Kairos app's front on-screen window id (CGWindowList through JXA), or null. */
const kairosWindowId = () => {
  const jxa = `ObjC.import("CoreGraphics"); const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))) || [];
    const w = list.find((x) => x.kCGWindowOwnerName === "Kairos" && x.kCGWindowLayer === 0 && (x.kCGWindowBounds?.Width ?? 0) > 200); w ? String(w.kCGWindowNumber) : "";`;
  try { return execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], { encoding: "utf8", timeout: 10_000 }).trim() || null; } catch { return null; }
};
const shots = {};
const shoot = (name) => {
  if (SHOTS === null) return;
  const id = kairosWindowId();
  if (id === null) { shots[name] = "no on-screen Kairos window"; return; }
  const file = join(SHOTS, `kai105-${name}.png`);
  try { execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l", id, file], { timeout: 15_000 }); shots[name] = file; } catch (error) { shots[name] = `capture failed: ${String(error.message ?? error)}`; }
};

const checks = {};
let failed = null;
try {
  // A new worktree is a new folder to Claude; its trust dialog defaults to "No, exit".
  if (await waitScreen(/trust\s*this\s*folder/i, 15_000)) { await sleep(2_000); type("\x1b[B"); await sleep(1_000); type("\r"); }
  await waitScreen(/for\s*shortcuts|Try\s*"/i, 20_000);
  await sleep(1_000);

  // 1. One prompt, one turn end.
  const p1 = await prompt("Reply with the single word ok. Use no tools.");
  const ended = await waitFor((s) => s.state === "waiting_input" && s.source === "hook" && s.corroboration === "corroborated", 90_000);
  checks.turn_end = { prompt_ms: p1, corroborated_ms: ended, pass: ended !== null && latest().wait_reason === "turn_end", view: latest() };
  await sleep(2_000);
  shoot("idle");

  // 2. Esc while the reply streams.
  const p2 = await prompt("Write a 600-word story about a lighthouse keeper. Use no tools.");
  await waitFor((s) => s.state === "running", 15_000);
  await waitScreen(/lighthouse|keeper/i, 40_000);
  await sleep(1_500);
  const esc = Date.now() - t0;
  type("\x1b");
  const shown = await waitFor((s) => s.state === "waiting_input", 10_000);
  checks.esc_while_streaming = { prompt_ms: p2, esc_ms: esc, waiting_input_ms: shown, latency_ms: shown === null ? null : shown - esc, pass: shown !== null && shown - esc <= 1_500, view: latest() };
  await sleep(2_000);

  // 3. KAI-105: a structured question reads Question, and stays one past the 60 s idle_prompt reminder.
  const p3 = await prompt("Use the AskUserQuestion tool once to ask me whether I prefer red or blue. Do nothing else and use no other tool.");
  const asked = await waitFor((s) => s.state === "waiting_input" && s.wait_reason === "question", 60_000);
  shoot("question");
  await sleep(75_000);
  const held = latest();
  type("\x1b");
  const dismissed = await waitFor((s) => s.state === "waiting_input" && s.wait_reason === "turn_end", 15_000);
  checks.question = { prompt_ms: p3, question_ms: asked, after_75s: held, esc_turn_end_ms: dismissed,
    pass: asked !== null && held?.state === "waiting_input" && held?.wait_reason === "question", view: latest() };

  // 4. A "Status wrong?" mark on the shown view, exactly as StatusMarker sends it.
  const shownView = structuredClone(lastView);
  const mark = await client.request("status.feedback", { agent_id: agentId, verdict: "wrong", correct: "waiting_input", note: "[wait_reason=question] KAI-105 installed sanity mark", surface: "header", shown: shownView });
  checks.status_mark = { shown_wait_reason: shownView?.wait_reason ?? null, ok: mark.ok, error: mark.ok ? null : mark.error, pass: mark.ok === true && Object.hasOwn(shownView ?? {}, "wait_reason") };
  await sleep(2_000);

  // 5. Decision D1: a real approval still needs approval after the permission_prompt notification (about 6 s).
  const p5 = await prompt("Use the Bash tool once to run exactly: mkdir kai105-approval-check . Do nothing else.");
  const prompted = await waitFor((s) => s.state === "waiting_approval", 60_000);
  shoot("approval");
  await sleep(12_000);
  const stillApproval = latest();
  type("\x1b");
  const denied = await waitFor((s) => s.state === "waiting_input", 15_000);
  checks.approval = { prompt_ms: p5, approval_ms: prompted, after_12s: stillApproval, esc_waiting_input_ms: denied,
    pass: prompted !== null && stillApproval?.state === "waiting_approval" && stillApproval?.wait_reason === null, view: latest() };
} catch (error) {
  failed = error;
} finally {
  stop = true;
  await sleep(100);
  // Record the end: on 2026-12-02 the KSP call left the session running unnoticed.
  const ended = await client.request("session.terminate", { ...key, command_id: uuidv7() }).catch((error) => ({ ok: false, error: String(error) }));
  client.close();
  let terminate = ended.ok ? "ksp" : `ksp failed: ${JSON.stringify(ended.error)}`;
  if (!ended.ok) { try { execFileSync(KAIROS, ["session", "terminate", key.session_id, "--json"], { timeout: 30_000 }); terminate += "; cli ok"; } catch (error) { terminate += `; cli failed: ${String(error.message ?? error)}`; } }
  try { execFileSync(KAIROS, ["task", "status", taskId, "cancelled"], { timeout: 30_000 }); } catch { /* best effort */ }
  const result = { model: MODEL, session: key, agent_id: agentId, task_id: taskId, project_id: projectId, checks, shots, terminate, timeline, failed: failed === null ? null : String(failed.stack ?? failed) };
  if (out !== null) writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ checks, timeline }, null, 1));
  if (failed !== null || !checks.turn_end?.pass || !checks.esc_while_streaming?.pass || !checks.question?.pass || !checks.status_mark?.pass || !checks.approval?.pass) process.exitCode = 1;
}
