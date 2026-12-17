// M8-C5: the state machines are total. Every (state, trigger) pair in M8 sections 5.1, 5.2, and
// 6.2 has a tested outcome, checked against an oracle written from the tables themselves; a
// 10,000-step random walk reaches 0 undocumented states. The storage-backed walk, which also
// proves the rows persist what the machine says, is services/kairosd/test/identity-walk.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RUNTIME_STATES,
  STAGES,
  TASK_STATUSES,
  kspSessionState,
  reachableSnapshots,
  runtimeTransition,
  stageToStatus,
  stageTransition,
  taskTransition,
  triggerVariants,
} from "@kairos/domain";

// ---------------------------------------------------------------- section 6.2 oracle

const WAITING = ["waiting_input", "waiting_approval", "blocked"];
const SIGNAL = ["hook", "transcript"];
const keep = (s, state) => ({ state, live: s.live, terminating: s.terminating });
const end = (state) => ({ state, live: false, terminating: false });

// Rows in the order they are matched. Row 13 is matched before rows 10 to 12 for a live completed
// or failed session (the documented reading of the overlap; evidence/amendment-proposals.md).
const ROWS = [
  [2, (s, t) => s.state === "created" && t.kind === "spawn_sent", () => end("starting")],
  [3, (s, t) => s.state === "created" && t.kind === "launch_refused", () => end("failed")],
  // KAI-159: a resumed generation (row 16 sends no prompt) starts at its prompt.
  [4, (s, t) => s.state === "starting" && t.kind === "host_running", (s, t) => ({ state: t.resumed === true ? "waiting_input" : "running", live: true, terminating: false })],
  // KAI-233 (the maintainer, 2026-12-16): a resume that cannot start keeps its conversation, so it sleeps; only a first launch fails.
  [5, (s, t) => s.state === "starting" && (t.kind === "host_failed" || t.kind === "spawn_timeout"), (s, t) => end(t.resumed === true ? "sleeping" : "failed")],
  [17, (_s, t) => t.source === "heuristic", (s) => s],
  [6, (s, t) => t.kind === "status" && SIGNAL.includes(t.source) && (["running", ...WAITING].includes(s.state) || (s.state === "completed" && s.live)), (s, t) => keep(s, t.to)],
  [7, (s, t) => t.kind === "activity" && SIGNAL.includes(t.source) && (WAITING.includes(s.state) || (["completed", "failed"].includes(s.state) && s.live)), (s) => keep(s, "running")],
  [8, (s, t) => t.kind === "completion_accepted" && ["running", ...WAITING].includes(s.state), (s) => keep(s, "completed")],
  [9, (s, t) => t.kind === "failure_reported" && ["hook", "agent"].includes(t.source) && ["running", ...WAITING].includes(s.state), (s) => keep(s, "failed")],
  [10, (s, t) => t.kind === "terminate_requested" && s.live, (s) => ({ ...s, terminating: true })],
  [13, (s, t) => t.kind === "exit" && s.live && ["completed", "failed"].includes(s.state), (s) => end(s.state)],
  [10, (s, t) => t.kind === "exit" && s.live && t.reason === "terminated", () => end("cancelled")],
  [11, (s, t) => t.kind === "exit" && s.live && s.state !== "completed" && t.reason === "killed", () => end("failed")],
  [12, (s, t) => t.kind === "exit" && s.live && s.state !== "completed" && ["exited", "host_drain"].includes(t.reason), () => end("sleeping")],
  [14, (s, t) => t.kind === "host_lost" && s.live, () => end("sleeping")],
  [15, (s, t) => t.kind === "epoch_mismatch" && s.live, () => end("sleeping")],
  [16, (s, t) => t.kind === "resume_accepted" && !s.live && ["sleeping", "failed", "cancelled", "completed"].includes(s.state), () => end("starting")],
];

function oracle(s, t) {
  if (s === null) return t.kind === "launch_intent" ? { row: 1, to: end("created") } : { row: 18, to: null };
  for (const [row, when, to] of ROWS) if (when(s, t)) return { row, to: to(s, t) };
  return { row: 18, to: s };
}

test("M8-C5: every (runtime snapshot, trigger) pair of section 6.2 has the documented outcome", () => {
  const snapshots = reachableSnapshots();
  const triggers = triggerVariants();
  // The snapshot space, written out independently: 10 states, with live and terminating where they apply.
  assert.equal(snapshots.length, 18);
  assert.deepEqual(new Set(snapshots.map((s) => s.state)), new Set(RUNTIME_STATES));
  assert.equal(triggers.length, 39);
  let pairs = 0;
  const rowsSeen = new Set();
  for (const s of [null, ...snapshots]) {
    for (const t of triggers) {
      const got = runtimeTransition(s, t);
      const want = oracle(s, t);
      const label = `${JSON.stringify(s)} × ${JSON.stringify(t)}`;
      assert.equal(got.row, want.row, label);
      if (want.to !== null) assert.deepEqual(got.to, want.to, label);
      assert.equal(got.applied, want.row !== 17 && want.row !== 18, label);
      // Rows 3 and 5 raise launch_failed; 14 and 15 a runtime fault; 11 (Q1 A) and every other row none.
      // A resume that cannot start (row 5, KAI-233) is no fault: its conversation is intact.
      const attention = got.row === 5 && t.resumed === true ? null : { 3: "launch_failed", 5: "launch_failed", 14: "runtime_lost", 15: "epoch_mismatch" }[got.row] ?? null;
      assert.equal(got.attention, attention, label);
      // A generation starts at rows 2 and 16 and ends at every row that leaves no live process.
      const generation = [2, 16].includes(got.row) ? "started" : [3, 5, 11, 12, 13, 14, 15].includes(got.row) || (got.row === 10 && t.kind === "exit") ? "ended" : null;
      assert.equal(got.generation, generation, label);
      assert.equal(got.newGeneration, got.row === 16, label);
      pairs += 1;
      rowsSeen.add(got.row);
    }
  }
  console.log(`# M8-C5 runtime pairs: tested=${pairs} rows_reached=${rowsSeen.size}/18`);
  assert.equal(pairs, 19 * 39);
  assert.equal(rowsSeen.size, 18);
});

test("M8-C5: completion never comes from an exit, a turn end, or silence (section 6.1 [MP])", () => {
  for (const s of reachableSnapshots()) {
    for (const t of triggerVariants()) {
      const got = runtimeTransition(s, t);
      if (got.to.state === "completed" && s.state !== "completed") assert.equal(t.kind, "completion_accepted");
    }
  }
  // Every natural exit of a running agent sleeps, whatever its code (P-4); a turn end waits for input (Q2 A).
  const running = { state: "running", live: true, terminating: false };
  assert.equal(runtimeTransition(running, { kind: "exit", reason: "exited" }).to.state, "sleeping");
  assert.equal(runtimeTransition(running, { kind: "status", to: "waiting_input", source: "hook" }).to.state, "waiting_input");
});

// ---------------------------------------------------------------- section 5.1 oracle

const OPEN = ["backlog", "in-progress", "qa"];
function taskOracle(from, t) {
  if (from === null) return t.kind === "create" ? { ok: true, to: "backlog" } : { ok: false, code: "E_INVALID_ARGUMENT" };
  if (t.kind === "create") return { ok: false, code: "E_INVALID_ARGUMENT" };
  if (t.kind === "stage") {
    if (!OPEN.includes(from)) return { ok: false, code: "E_TASK_CLOSED" };
    if (!OPEN.includes(t.mapped)) return { ok: false, code: "E_INVALID_ARGUMENT" };
    return { ok: true, to: t.mapped };
  }
  if (OPEN.includes(from)) return { ok: true, to: t.to };
  // Closed and asked for the same status: unchanged, not refused (M8 refuses only "the other closed status"; KAI-091 review).
  if (t.to === from) return { ok: true, to: from };
  if (OPEN.includes(t.to) && t.by === "user") return { ok: true, to: t.to };
  return { ok: false, code: "E_TASK_CLOSED" };
}

test("M8-C5: every (task status, trigger) pair of section 5.1 has the documented outcome", () => {
  const triggers = [
    { kind: "create" },
    ...TASK_STATUSES.map((mapped) => ({ kind: "stage", mapped })),
    ...TASK_STATUSES.flatMap((to) => ["user", "agent"].map((by) => ({ kind: "update", to, by }))),
  ];
  let pairs = 0;
  for (const from of [null, ...TASK_STATUSES]) {
    for (const t of triggers) {
      const got = taskTransition(from, t);
      const want = taskOracle(from, t);
      const label = `${from} × ${JSON.stringify(t)}`;
      assert.equal(got.ok, want.ok, label);
      if (want.ok) assert.equal(got.to, want.to, label);
      else assert.equal(got.code, want.code, label);
      pairs += 1;
    }
  }
  console.log(`# M8-C5 task pairs: tested=${pairs}`);
  assert.equal(pairs, 6 * 16);
});

test("M8-C5: every (stage, trigger) pair of section 5.2 has the documented outcome", () => {
  const evidence = ["resolved", "absent", "missing", "escapes", "symlink", "not_regular"];
  const triggers = [{ kind: "create" }, ...STAGES.flatMap((stage) => evidence.map((e) => ({ kind: "stage", stage, evidence: e })))];
  let pairs = 0;
  for (const from of [null, ...STAGES]) {
    for (const t of triggers) {
      const got = stageTransition(from, t);
      const label = `${from} × ${JSON.stringify(t)}`;
      if (from === null) assert.deepEqual(got.ok ? got.to : got.code, t.kind === "create" ? "backlog" : "E_INVALID_ARGUMENT", label);
      else if (t.kind === "create") assert.equal(got.code, "E_INVALID_ARGUMENT", label);
      // Any stage may follow any other; only the artifact decides.
      else if (t.evidence === "resolved") assert.deepEqual(got, { ok: true, to: t.stage }, label);
      else assert.equal(got.code, "E_STAGE_EVIDENCE", label);
      pairs += 1;
    }
  }
  console.log(`# M8-C5 stage pairs: tested=${pairs}`);
  assert.equal(pairs, 10 * 55);
});

test("M8-C5: a 10,000-step random walk reaches 0 undocumented states", () => {
  // A seeded generator, so a failure reproduces.
  let seed = 0x2545f491;
  const rand = (n) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  const documented = new Set(reachableSnapshots().map((s) => JSON.stringify(s)));
  const triggers = triggerVariants();
  let s = null;
  let undocumented = 0;
  const rows = new Set();
  for (let step = 0; step < 10_000; step += 1) {
    // One step in 40 launches a new session, so the walk revisits created and its rows.
    if (rand(40) === 0) s = null;
    const out = runtimeTransition(s, s === null ? { kind: "launch_intent" } : triggers[rand(triggers.length)]);
    rows.add(out.row);
    if (s === null && out.row !== 1) continue;
    if (!documented.has(JSON.stringify(out.to)) || out.row < 1 || out.row > 18) undocumented += 1;
    s = out.to;
    let task = "backlog";
    const tt = taskTransition(task, { kind: "update", to: TASK_STATUSES[rand(5)], by: rand(2) ? "user" : "agent" });
    if (tt.ok) task = tt.to;
    if (!TASK_STATUSES.includes(task)) undocumented += 1;
  }
  console.log(`# M8-C5 random walk: steps=10000 undocumented=${undocumented} rows_reached=${rows.size}/18`);
  assert.equal(undocumented, 0);
  assert.equal(rows.size, 18);
});

test("section 6.2 mapping: M1's KSP state is derived from the row and host liveness, never stored", () => {
  const row = (state, extra = {}) => ({ state, ended: null, exit_json: null, terminating: 0, ...extra });
  assert.equal(kspSessionState(row("created"), false), "starting");
  assert.equal(kspSessionState(row("starting"), false), "starting");
  for (const state of ["running", "waiting_input", "waiting_approval", "blocked", "completed", "failed"]) {
    assert.equal(kspSessionState(row(state), true), "running", state);
  }
  assert.equal(kspSessionState(row("running", { terminating: 1 }), true), "terminating");
  for (const state of ["cancelled", "sleeping", "completed", "failed"]) {
    assert.equal(kspSessionState(row(state, { exit_json: '{"reason":"exited"}' }), false), "exited", state);
  }
  assert.equal(kspSessionState(row("failed", { ended: "launch_failed" }), false), "failed");
  assert.equal(kspSessionState(row("sleeping", { ended: "runtime_lost" }), false), "orphaned");
  assert.equal(kspSessionState(row("sleeping", { ended: "epoch_mismatch" }), false), "orphaned");
});

test("stage to task status [MP]: 9 of 9 stages map to the master plan's status", () => {
  const want = {
    backlog: "backlog",
    idea: "in-progress",
    planning: "in-progress",
    implementation: "in-progress",
    testing: "in-progress",
    refinement: "in-progress",
    deployment: "in-progress",
    qa: "qa",
    "deployed-verification": "qa",
  };
  assert.deepEqual(STAGES, Object.keys(want));
  let mapped = 0;
  for (const stage of STAGES) {
    assert.equal(stageToStatus(stage), want[stage], stage);
    mapped += 1;
  }
  console.log(`# M8-C6 stage mapping: mapped=${mapped}/9`);
  assert.equal(mapped, 9);
});
