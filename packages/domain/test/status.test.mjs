// Outline 1.6, M8 sections 8 and 9, with a simulated clock (no timers, no I/O except temp files
// for the completion artifacts). M8-C9 completion needs evidence, M8-C10 ranking and expiry,
// M8-C11 source and age on every view, and the process-only rule of M8-C8.
// Expected values come from the section 8.2 and 8.3 tables, written out per sequence; they are
// never computed by the code under test.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_STATUS_POLICY,
  applyCompletion,
  applyProcessTrigger,
  evaluateCompletion,
  makeObservation,
  observationFromRow,
  observationRow,
  recordObservation,
  startTracker,
  statusAt,
  statusPolicy,
  statusViewProblems,
} from "@kairos/domain";

const S = "0193a0c0-0000-7000-8000-000000000001";
const T0 = Date.parse("2026-11-16T12:00:00.000Z");
const at = (sec) => T0 + sec * 1000;

/** Every view any test here produces; M8-C11 checks them all at the end. */
const VIEWS = [];

function view(tracker, sec, policy = DEFAULT_STATUS_POLICY) {
  const result = statusAt(tracker, at(sec), policy);
  VIEWS.push(result.view);
  return result;
}

/** Row 1, row 2, row 4: a live session, running, with the process source attached at t = 0. */
function live(policy = DEFAULT_STATUS_POLICY) {
  let t = startTracker(S, 1, at(-2));
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, at(-1), { channel: "pty:spawn" }).tracker;
  t = applyProcessTrigger(t, { kind: "host_running" }, at(0), { channel: "host:attached" }).tracker;
  void policy;
  return t;
}

/**
 * Runs one scripted sequence. Steps:
 *   ["obs", source, sec, state, extra]   an observation observed (and received) at sec
 *   ["exit", reason, sec, code]          the process exits
 *   ["terminate", sec]                   session.terminate intent
 *   ["lost", sec] / ["epoch", sec]       host lost / epoch mismatch
 *   ["complete", sec, verified]          an evaluated completion record
 */
function run(steps, policy = DEFAULT_STATUS_POLICY, stateMap = {}) {
  let t = live(policy);
  const records = [];
  for (const step of steps) {
    const [kind] = step;
    if (kind === "obs") {
      const [, source, sec, state, extra = {}] = step;
      const { received, ...rest } = extra;
      const obs = makeObservation({ session_id: S, runtime_epoch: 1, source, channel: `${source}:test`, observed_at: at(sec), state, ...rest }, policy);
      const result = recordObservation(t, obs, received === undefined ? at(sec) : at(received), policy, stateMap);
      t = result.tracker;
      records.push(result.record);
    } else if (kind === "exit") {
      t = applyProcessTrigger(t, { kind: "exit", reason: step[1] }, at(step[2]), { channel: "pty:exit", exit_code: step[3] ?? null }).tracker;
    } else if (kind === "terminate") {
      t = applyProcessTrigger(t, { kind: "terminate_requested" }, at(step[1]), { channel: "ksp:session.terminate" }).tracker;
    } else if (kind === "lost") {
      t = applyProcessTrigger(t, { kind: "host_lost" }, at(step[1]), { channel: "host:lost" }).tracker;
    } else if (kind === "epoch") {
      t = applyProcessTrigger(t, { kind: "epoch_mismatch" }, at(step[1]), { channel: "host:epoch" }).tracker;
    } else if (kind === "complete") {
      t = applyCompletion(t, { completion_id: `c-${step[1]}`, verified: step[2] }, at(step[1])).tracker;
    } else {
      throw new Error(`unknown step ${kind}`);
    }
  }
  return { tracker: t, records };
}

const pick = (v, keys) => Object.fromEntries(keys.map((k) => [k, v[k]]));

// ---------------------------------------------------------------- M8-C10: 50+ scripted sequences

const RUN_KNOWN = (source) => ({ state: "running", source, activity: "known", stale: false });
const PROCESS_ONLY = { state: "running", source: "process", activity: "unknown", stale: false };
const SEQUENCES = [];

// Group A, section 8.2 rows 1 to 4: each hook and transcript state, just before and just after its expiry.
for (const [source, expiry] of [["hook", 120], ["transcript", 300]]) {
  SEQUENCES.push([`${source} running, before expiry`, [["obs", source, 10, "running"]], 10 + expiry - 1, RUN_KNOWN(source)]);
  SEQUENCES.push([`${source} running, after expiry falls back to the process`, [["obs", source, 10, "running"]], 10 + expiry, PROCESS_ONLY]);
  for (const state of ["waiting_input", "waiting_approval", "blocked"]) {
    const held = { state, source, activity: "known", stale: false };
    SEQUENCES.push([`${source} ${state}, before its activity expiry`, [["obs", source, 10, state]], 10 + expiry - 1, held]);
    SEQUENCES.push([`${source} ${state}, never expires while live`, [["obs", source, 10, state]], 10 + expiry * 10, held]);
  }
}

// Group B: ranking, supersession, fallback, heuristics, process facts, and refusals.
SEQUENCES.push(
  ["hook outranks an older transcript", [["obs", "transcript", 10, "waiting_input"], ["obs", "hook", 20, "running"]], 30, RUN_KNOWN("hook")],
  ["a newer transcript never overrides an unexpired hook", [["obs", "hook", 10, "running"], ["obs", "transcript", 20, "waiting_input"]], 30, RUN_KNOWN("hook")],
  ["the hook expires, so the newer transcript wins", [["obs", "hook", 10, "running"], ["obs", "transcript", 20, "waiting_input"]], 131, { state: "waiting_input", source: "transcript", activity: "known", stale: false }],
  ["a held hook state outranks transcript activity", [["obs", "hook", 10, "waiting_approval"], ["obs", "transcript", 20, "running"]], 30, { state: "waiting_approval", source: "hook", activity: "known", stale: false }],
  ["a newer hook supersedes a held one, then expires", [["obs", "hook", 10, "waiting_input"], ["obs", "hook", 20, "running"]], 141, PROCESS_ONLY],
  ["a turn end supersedes hook activity", [["obs", "hook", 10, "running"], ["obs", "hook", 20, "waiting_input"]], 500, { state: "waiting_input", source: "hook", activity: "known", stale: false }],
  ["within one source the newest wins", [["obs", "transcript", 10, "running"], ["obs", "transcript", 20, "blocked"]], 30, { state: "blocked", source: "transcript", activity: "known", stale: false }],
  ["a heuristic sets activity only", [["obs", "heuristic", 10, null, { activity: "output_recent" }]], 20, { ...PROCESS_ONLY, activity: "output_recent" }],
  ["a quiet heuristic", [["obs", "heuristic", 10, null, { activity: "quiet" }]], 20, { ...PROCESS_ONLY, activity: "quiet" }],
  ["an expired heuristic leaves activity unknown", [["obs", "heuristic", 10, null, { activity: "output_recent" }]], 130, PROCESS_ONLY],
  ["a heuristic never shows over a hook", [["obs", "hook", 10, "running"], ["obs", "heuristic", 11, null, { activity: "quiet" }]], 20, RUN_KNOWN("hook")],
  ["a live process alone shows running, activity unknown", [], 3600, PROCESS_ONLY],
  ["host link detached, inside the 5 s window", [["obs", "process", 10, "running", { channel: "host:detached" }]], 14, PROCESS_ONLY],
  ["host link detached past 5 s shows the last state, stale", [["obs", "process", 10, "running", { channel: "host:detached" }]], 16, { state: "running", source: "process", activity: "unknown", stale: true }],
  ["a held hook state survives a detached link", [["obs", "hook", 5, "waiting_input"], ["obs", "process", 10, "running", { channel: "host:detached" }]], 20, { state: "waiting_input", source: "hook", activity: "known", stale: false }],
  ["process end overrides an unexpired hook", [["obs", "hook", 10, "running"], ["exit", "exited", 20, 0]], 30, { state: "sleeping", source: "process", channel: "pty:exit", ended: "exited", exit_code: 0, stale: false }],
  ["a signal death fails", [["obs", "hook", 10, "running"], ["exit", "killed", 20, null]], 30, { state: "failed", source: "process", ended: "killed" }],
  ["terminate then exit cancels", [["terminate", 10], ["exit", "terminated", 11, null]], 30, { state: "cancelled", source: "process", ended: "terminated" }],
  ["host lost sleeps", [["obs", "hook", 10, "running"], ["lost", 20]], 30, { state: "sleeping", ended: "runtime_lost", source: "process" }],
  ["epoch mismatch sleeps", [["epoch", 20]], 30, { state: "sleeping", ended: "epoch_mismatch", source: "process" }],
  ["a hook failure holds while live", [["obs", "hook", 10, "failed"]], 500, { state: "failed", source: "hook", activity: "known", stale: false }],
  ["a transcript cannot report failure (row 9)", [["obs", "transcript", 10, "failed"]], 20, PROCESS_ONLY],
  ["a hook cannot propose completed", [["obs", "hook", 10, "completed"]], 20, PROCESS_ONLY],
  ["an unmapped provider state keeps the state and shows the raw value", [["obs", "hook", 10, null, { provider_state: "Thinking" }]], 20, { ...PROCESS_ONLY, provider_state: "Thinking" }],
  ["an older hook arriving late never wins", [["obs", "hook", 50, "running"], ["obs", "hook", 40, "waiting_input", { received: 55 }]], 60, RUN_KNOWN("hook")],
  ["a held hook state outranks newer transcript activity", [["obs", "hook", 10, "waiting_input"], ["obs", "transcript", 20, "running"]], 30, { state: "waiting_input", source: "hook", activity: "known", stale: false }],
  ["an older transcript proposal never wins after a newer hook refresh expires", [["obs", "transcript", 5, "waiting_input"], ["obs", "hook", 10, "running"]], 131, PROCESS_ONLY],
  ["30 min of silence after activity is running, activity unknown, never completed", [["obs", "hook", 10, "running"]], 1810, PROCESS_ONLY],
  ["a verified completion completes", [["obs", "hook", 10, "running"], ["complete", 20, true]], 30, { state: "completed", source: "hook", channel: "ksp:agent.report", stale: false }],
  ["an unverified completion changes nothing", [["obs", "hook", 10, "running"], ["complete", 20, false]], 30, { state: "running", source: "hook", completion: { completion_id: "c-20", verified: false } }],
  ["an exit keeps an accepted completion (row 13)", [["complete", 20, true], ["exit", "exited", 30, 0]], 40, { state: "completed", ended: "exited", exit_code: 0 }],
  ["activity after a live completion resumes running (row 7)", [["complete", 20, true], ["obs", "hook", 30, "running"]], 40, RUN_KNOWN("hook")],
  ["an exit keeps a reported failure (row 13)", [["obs", "hook", 10, "failed"], ["exit", "killed", 20, null]], 30, { state: "failed", ended: "killed" }],
  ["hook activity ends a transcript block", [["obs", "transcript", 10, "blocked"], ["obs", "hook", 20, "running"]], 30, RUN_KNOWN("hook")],
  ["an observation for another epoch is refused", [["obs", "hook", 10, "waiting_input", { runtime_epoch: 2 }]], 20, PROCESS_ONLY],
  ["an observation that expired on arrival changes no state, but supersedes the held one, so the state shows stale", [["obs", "hook", 0, "waiting_input", { received: 1 }], ["obs", "hook", 5, "running", { received: 200 }]], 201, { state: "waiting_input", source: "hook", stale: true }],
  ["terminal text never completes", [["obs", "heuristic", 10, null, { activity: "output_recent", detail: { text: "Task complete" } }]], 20, { ...PROCESS_ONLY, activity: "output_recent" }],
  ["transcript running expires exactly at 300 s", [["obs", "transcript", 0, "running"]], 300, PROCESS_ONLY],
);

// Group C: manifest-shaped policies (section 7.3 rule 4, and M8-C14's gate).
const GATED = statusPolicy({ hook: { enabled: false } });
const SHORT_HOOK = statusPolicy({ hook: { expiry_seconds: 60 } });
const SEQUENCES_WITH_POLICY = [
  ["a gated hook changes nothing", [["obs", "hook", 10, "waiting_input"]], 20, PROCESS_ONLY, GATED],
  ["a gated hook leaves the transcript in charge", [["obs", "hook", 10, "running"], ["obs", "transcript", 11, "waiting_input"]], 20, { state: "waiting_input", source: "transcript", activity: "known", stale: false }, GATED],
  ["a manifest expiry override shortens hook activity", [["obs", "hook", 0, "running"]], 61, PROCESS_ONLY, SHORT_HOOK],
  ["a manifest expiry override, before it", [["obs", "hook", 0, "running"]], 59, RUN_KNOWN("hook"), SHORT_HOOK],
];

test("M8-C10: 100% of 50 or more scripted observation sequences give the section 8.3 status", () => {
  const all = [...SEQUENCES.map((s) => [...s, DEFAULT_STATUS_POLICY]), ...SEQUENCES_WITH_POLICY];
  assert.ok(all.length >= 50, `${all.length} sequences`);
  let passed = 0;
  for (const [name, steps, checkAt, expected, policy] of all) {
    const { tracker } = run(steps, policy);
    const { view: v } = view(tracker, checkAt, policy);
    assert.deepEqual(pick(v, Object.keys(expected)), expected, name);
    passed += 1;
  }
  assert.equal(passed, all.length);
  console.log(`# M8-C10 sequences: ${passed}/${all.length}`);
});

test("M8-C10: a lower source never overrides an unexpired higher one, except process end", () => {
  const { records } = run([["obs", "hook", 10, "waiting_approval"], ["obs", "transcript", 20, "running"], ["obs", "process", 30, "running"]]);
  assert.deepEqual(records.map((r) => r.effect), ["transition", "ignored", "ignored"]);
  assert.match(records[1].reason, /outranked by hook/);
  const ended = run([["obs", "hook", 10, "waiting_approval"], ["exit", "exited", 20, 0]]);
  assert.equal(view(ended.tracker, 21).view.state, "sleeping");
});

test("M8-C10: 10 of 10 hook turn ends with no transcript or process corroboration show unverified after the hook's expiry", () => {
  const ENDS = [
    ["Stop", "waiting_input", "turn"],
    ["Interrupt", "waiting_input", "turn"],
    ["Stop after a tool", "waiting_input", "turn"],
    ["Stop with a final message", "waiting_input", "turn"],
    ["SessionEnd", "waiting_input", "session"],
    ["Stop at t=0", "waiting_input", "turn"],
    ["Stop after a blocked turn", "waiting_input", "turn"],
    ["Stop after an approval", "waiting_input", "turn"],
    ["Interrupt during a tool", "waiting_input", "turn"],
    ["SessionEnd after a resume", "waiting_input", "session"],
  ];
  let unverified = 0;
  for (const [i, [name, state, ends]] of ENDS.entries()) {
    const start = i * 7;
    const prior = i === 6 ? [["obs", "hook", start, "blocked"]] : i === 7 ? [["obs", "hook", start, "waiting_approval"]] : [["obs", "hook", start, "running"]];
    const { tracker, records } = run([...prior, ["obs", "hook", start + 3, state, { ends, channel: `codex:hook:${name}` }]]);
    assert.equal(records.at(-1).effect, "transition", name);
    assert.equal(view(tracker, start + 3 + 60).view.corroboration, "pending", `${name}: pending inside the window`);
    const after = view(tracker, start + 3 + 120).view;
    assert.equal(after.state, "waiting_input", name);
    assert.equal(after.corroboration, "unverified", name);
    unverified += 1;
  }
  assert.equal(unverified, 10);
});

test("M8-C10: a hook turn end matched by the rollout inside the window is corroborated, and corroboration never changes which state wins", () => {
  const after = run([["obs", "hook", 10, "running"], ["obs", "hook", 20, "waiting_input", { ends: "turn" }], ["obs", "transcript", 22, "waiting_input"]]);
  assert.equal(view(after.tracker, 200).view.corroboration, "corroborated");
  const before = run([["obs", "transcript", 18, "waiting_input"], ["obs", "hook", 20, "waiting_input", { ends: "turn" }]]);
  assert.equal(view(before.tracker, 30).view.corroboration, "corroborated");
  const late = run([["obs", "hook", 20, "waiting_input", { ends: "turn" }], ["obs", "transcript", 141, "waiting_input"]]);
  const lateView = view(late.tracker, 150).view;
  assert.equal(lateView.corroboration, "unverified");
  assert.equal(lateView.source, "hook", "the hook still wins; it only renders as unverified");
  assert.equal(lateView.state, "waiting_input");
});

test("M8-C10 rule 6: provider states map through the adapter's stateMap; unmapped ones stay visible", () => {
  const map = { WaitingOnApproval: "waiting_approval" };
  const mapped = run([["obs", "hook", 10, null, { provider_state: "WaitingOnApproval" }]], DEFAULT_STATUS_POLICY, map);
  assert.deepEqual(pick(view(mapped.tracker, 20).view, ["state", "provider_state"]), { state: "waiting_approval", provider_state: "WaitingOnApproval" });
  for (const raw of ["Thinking", "SystemError2", "NotLoaded", "", "turn/compacting", "x".repeat(200)]) {
    const kept = run([["obs", "hook", 10, null, { provider_state: raw }]], DEFAULT_STATUS_POLICY, map);
    const v = view(kept.tracker, 20).view;
    assert.equal(v.state, "running", raw);
    assert.equal(v.provider_state, raw, "raw value kept");
  }
});

// ---------------------------------------------------------------- M8-C9: completion needs evidence

function roots(t) {
  const dir = mkdtempSync(join(tmpdir(), "kai036-c9-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "ws");
  const task = join(dir, "task");
  mkdirSync(join(workspace, "out"), { recursive: true });
  mkdirSync(task);
  writeFileSync(join(workspace, "out", "test.log"), "47 pass, 0 fail\n");
  writeFileSync(join(workspace, "out", "lint.log"), "0 warnings\n");
  writeFileSync(join(task, "evidence.md"), "# evidence\n");
  symlinkSync("/etc/hosts", join(workspace, "out", "link"));
  return { workspace, task };
}

const REPORT = (artifacts) => ({ claimed_outcome: "Feature done", validation_artifacts: artifacts, remaining_risks: [] });

test("M8-C9: 0 of 8 non-evidence cases reach completed; 5 of 5 reports with resolvable artifacts do", (t) => {
  const r = roots(t);
  const nonEvidence = [
    ["exit 0", [["obs", "hook", 10, "running"], ["exit", "exited", 20, 0]]],
    ["exit 1", [["obs", "hook", 10, "running"], ["exit", "exited", 20, 1]]],
    ["signal", [["obs", "hook", 10, "running"], ["exit", "killed", 20, null]]],
    ['"Task complete" in terminal text', [["obs", "heuristic", 10, null, { activity: "output_recent", detail: { text: "Task complete" } }]]],
    ["turn end", [["obs", "hook", 10, "running"], ["obs", "hook", 20, "waiting_input", { ends: "turn" }], ["obs", "transcript", 21, "waiting_input"]]],
    ["provider stop with a final message", [["obs", "hook", 10, "running"], ["obs", "hook", 20, null, { provider_state: "Stop", ends: "turn", detail: { last_assistant_message: "All done." } }], ["obs", "hook", 20, "completed", { channel: "codex:hook:Stop" }]]],
    ["30 min silence", [["obs", "hook", 10, "running"]]],
  ];
  let completed = 0;
  for (const [name, steps] of nonEvidence) {
    const { tracker } = run(steps);
    const v = view(tracker, 1810).view;
    assert.notEqual(v.state, "completed", name);
    if (v.state === "completed") completed += 1;
  }
  // Case 8: a completion report with no validation artifact.
  const empty = evaluateCompletion(REPORT([]), r);
  assert.equal(empty.verified, false);
  assert.deepEqual(empty.failing_rules, ["no validation artifact"]);
  const { tracker: t8 } = run([["obs", "hook", 10, "running"], ["complete", 20, empty.verified]]);
  assert.equal(view(t8, 30).view.state, "running", "no validation artifact");
  assert.equal(completed, 0);

  const resolvable = [
    [{ path: join(r.workspace, "out", "test.log") }],
    [{ path: "out/test.log" }],
    [{ path: join(r.task, "evidence.md") }],
    [{ command: "pnpm test", output_path: "out/test.log" }],
    [{ path: "out/test.log" }, { path: "out/lint.log" }, { path: join(r.task, "evidence.md") }],
  ];
  let reached = 0;
  for (const artifacts of resolvable) {
    const evaluation = evaluateCompletion(REPORT(artifacts), r);
    assert.equal(evaluation.verified, true, JSON.stringify(evaluation.failing_rules));
    for (const a of evaluation.artifacts) assert.match(a.sha256, /^[0-9a-f]{64}$/);
    const { tracker } = run([["obs", "hook", 10, "running"], ["complete", 20, evaluation.verified]]);
    if (view(tracker, 30).view.state === "completed") reached += 1;
  }
  assert.equal(reached, 5);
});

test("M8-C9: unverifiable reports are stored unverified with every failing rule named, and never hash a refused path", (t) => {
  const r = roots(t);
  const cases = [
    [{ ...REPORT([{ path: "out/test.log" }]), claimed_outcome: "  " }, /claimed_outcome is empty/],
    [{ ...REPORT([{ path: "out/test.log" }]), remaining_risks: null }, /remaining_risks/],
    [REPORT([{ path: "../../etc/hosts" }]), /artifact refused/],
    [REPORT([{ path: "out/link" }]), /artifact refused \(symlink\)/],
    [REPORT([{ path: "out/missing.log" }]), /artifact refused \(missing\)/],
    [REPORT([{ path: "out" }]), /artifact refused \(not_regular\)/],
    [REPORT(["out/test.log"]), /not an ArtifactRef/],
    [REPORT(Array.from({ length: 65 }, () => ({ path: "out/test.log" }))), /more than 64/],
  ];
  for (const [report, rule] of cases) {
    const evaluation = evaluateCompletion(report, r);
    assert.equal(evaluation.verified, false);
    assert.match(evaluation.failing_rules.join("; "), rule);
    for (const a of evaluation.artifacts) if (!a.ok) assert.equal("sha256" in a, false, "a refused path is never hashed");
  }
});

// ---------------------------------------------------------------- M8-C8: process-only agents

test("M8-C8: a process-only agent shows running with activity unknown, at every age", () => {
  const t = live();
  for (const sec of [0, 1, 60, 3600, 86_400]) {
    assert.deepEqual(pick(view(t, sec).view, ["state", "activity", "source"]), { state: "running", activity: "unknown", source: "process" });
  }
});

// ---------------------------------------------------------------- M8-C11: source and age always shown

test("M8-C11: every StatusView produced in these fixtures carries source, confirmed_at, and stale, and passes the schema", () => {
  // Views from the tests above plus every state the tracker can render.
  let t = startTracker(S, 1, at(-2));
  VIEWS.push(statusAt(t, at(-2)).view);
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, at(-1), { channel: "pty:spawn" }).tracker;
  VIEWS.push(statusAt(t, at(-1)).view);
  assert.ok(VIEWS.length >= 100, `${VIEWS.length} views`);
  for (const v of VIEWS) {
    assert.deepEqual(statusViewProblems(v), [], JSON.stringify(v));
    for (const field of ["source", "confirmed_at", "stale"]) assert.ok(Object.hasOwn(v, field));
  }
  console.log(`# M8-C11 views checked: ${VIEWS.length}`);
});

test("M8-C11: the schema rejects a view missing any field, and any unknown field", () => {
  const good = view(live(), 1).view;
  assert.deepEqual(statusViewProblems(good), []);
  for (const field of Object.keys(good)) {
    const bad = { ...good };
    delete bad[field];
    assert.deepEqual(statusViewProblems(bad), [`missing ${field}`], field);
  }
  assert.deepEqual(statusViewProblems({ ...good, age: 3 }), ["unknown field age"]);
  assert.match(statusViewProblems({ ...good, confirmed_at: "yesterday" }).join(), /bad confirmed_at/);
  assert.match(statusViewProblems({ ...good, stale: "no" }).join(), /bad stale/);
  assert.match(statusViewProblems({ ...good, source: "app-server" }).join(), /bad source/);
  assert.deepEqual(statusViewProblems(null), ["not an object"]);
});

test("an observation round-trips through its M5 `observations` row", () => {
  const obs = makeObservation({ session_id: S, runtime_epoch: 2, source: "transcript", channel: "codex:rollout:task_complete", observed_at: at(1), received_at: at(2), state: "waiting_input", provider_state: "task_complete", ends: "turn", detail: { turn_id: "t1" } });
  const row = observationRow("0193a0c0-0000-7000-8000-0000000000f1", "0193a0c0-0000-7000-8000-0000000000a1", obs);
  assert.deepEqual(Object.keys(row).sort(), ["agent_id", "expires_at", "id", "observed_at", "payload_json", "source"]);
  assert.equal(row.expires_at, null);
  assert.deepEqual(observationFromRow(JSON.parse(JSON.stringify(row))), { ...obs, observation_id: row.id });
});

test("KAI-105 D1: with no interrupt hook, a newer transcript turn end supersedes the hook's differing proposal; ranking otherwise holds", () => {
  const d1 = { ...statusPolicy(), transcriptTurnEndSupersedesHook: true };
  const obs = (source, sec, state, extra = {}) => makeObservation({ session_id: S, runtime_epoch: 1, source, channel: `${source}:x`, observed_at: at(sec), state, ...extra }, d1);
  const step = (t, o, sec, policy = d1) => recordObservation(t, o, at(sec), policy);
  // Esc while a reply streams: hook running at 1 s, transcript interrupt at 5 s.
  let t = step(live(), obs("hook", 1, "running"), 1).tracker;
  let r = step(t, obs("transcript", 5, "waiting_input", { ends: "turn" }), 5);
  assert.equal(r.record.effect, "transition");
  assert.deepEqual([view(r.tracker, 5, d1).view.state, view(r.tracker, 5, d1).view.source], ["waiting_input", "transcript"]);
  // Without the flag (Codex), the hook keeps winning until it expires (section 8.2 unchanged).
  r = step(t, obs("transcript", 5, "waiting_input", { ends: "turn" }), 5, statusPolicy());
  assert.equal(r.record.effect, "ignored");
  // Esc on a permission prompt: a held waiting_approval is superseded too.
  t = step(live(), obs("hook", 1, "waiting_approval"), 1).tracker;
  r = step(t, obs("transcript", 3, "waiting_input", { ends: "turn" }), 3);
  assert.equal(view(r.tracker, 3, d1).view.state, "waiting_input");
  // A Stop hook and the transcript's turn end agree: the hook stays the source, corroborated.
  t = step(live(), obs("hook", 1, "running"), 1).tracker;
  t = step(t, obs("hook", 2, "waiting_input", { ends: "turn" }), 2).tracker;
  t = step(t, obs("transcript", 3, "waiting_input", { ends: "turn" }), 3).tracker;
  assert.deepEqual([view(t, 3, d1).view.source, view(t, 3, d1).view.corroboration], ["hook", "corroborated"]);
  // The next prompt's hook is newer than the turn end, so the hook wins again.
  r = step(t, obs("hook", 4, "running"), 4);
  assert.deepEqual([view(r.tracker, 4, d1).view.state, view(r.tracker, 4, d1).view.source], ["running", "hook"]);
  // A transcript record that is not a turn end never supersedes a hook.
  t = step(live(), obs("hook", 1, "waiting_approval"), 1).tracker;
  r = step(t, obs("transcript", 3, "running"), 3);
  assert.equal(view(r.tracker, 3, d1).view.state, "waiting_approval");
});
