// KAI-156 lane E: the idle-exit watcher (launch/idle-exit.ts) on a fake clock and fake ports. The
// status engine's waiting_input (a finished turn) starts the idle clock; a new turn, a typed input,
// a pending agent message, or a question stops or restarts it. The provider's quit is typed first;
// the terminate path runs only when the process stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IdleExitWatcher, idleExitProblem, IDLE_TERMINATE_GRACE_MS, QUIT_INPUT } from "../dist/launch/idle-exit.js";

const MIN = 60_000;
const S = "01a24d79-0000-7000-8000-000000000001";

function candidate(extra = {}) {
  return { session_id: S, runtime_epoch: 1, agent_id: "a", provider: "codex", state: "waiting_input", revision: 4, updated_at: 0, idle_exit_minutes: 10, question: false, pending_messages: 0, recorded: false, ...extra };
}

/** Fake ports: `rows` is what launch.idle_candidates answers; `exitOnQuit` ends the session when the quit is typed. */
function fake({ rows, exitOnQuit = true, quitOutcome = "sent" } = {}) {
  const f = {
    clock: 0,
    rows: rows ?? [candidate()],
    calls: [],
    alive: true,
    timers: [],
    traces: [],
  };
  f.ports = {
    candidates: async () => (f.alive ? f.rows.map((r) => ({ ...r })) : []),
    record: async (c, info) => { f.calls.push(["record", c.session_id, info]); return true; },
    quit: async (c, text, authorize) => {
      const why = await authorize();
      f.calls.push(["quit", text, why]);
      if (why !== null) return "not_sent";
      if (quitOutcome === "sent" && exitOnQuit) f.alive = false;
      return quitOutcome;
    },
    ended: async () => !f.alive,
    terminate: async (c, grace) => { f.calls.push(["terminate", c.session_id, grace]); f.alive = false; },
    now: () => f.clock,
    sleep: async (ms) => { f.clock += ms; },
    timer: (fn, ms) => { const t = { fn, at: f.clock + ms, live: true }; f.timers.push(t); return () => { t.live = false; }; },
    trace: (event, fields) => f.traces.push([event, fields]),
  };
  f.watcher = new IdleExitWatcher(f.ports, { sweepMs: 15_000, quitWaitMs: 15_000, inputQuietMs: 60_000 });
  f.at = async (ms) => { f.clock = ms; await f.watcher.sweep(); };
  f.kinds = () => f.calls.map((c) => c[0]);
  return f;
}

test("idle_exit_minutes: absent, or a whole number from 0 to 1440", () => {
  for (const ok of [undefined, 0, 1, 10, 1440]) assert.equal(idleExitProblem(ok), null, String(ok));
  for (const bad of [-1, 1.5, 1441, "10", null, true, Number.NaN]) assert.match(idleExitProblem(bad), /idle_exit_minutes must be a whole number of minutes from 0/, String(bad));
});

test("an idle Codex session gets /quit at the deadline, not before; the exit is recorded and nothing is terminated", async () => {
  const f = fake();
  await f.at(10 * MIN - 1);
  assert.deepEqual(f.calls, [], "one millisecond early: nothing happens");
  await f.at(10 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record"]);
  assert.deepEqual(f.calls[0], ["quit", QUIT_INPUT.codex, null]);
  assert.equal(QUIT_INPUT.codex, "/quit");
  assert.deepEqual(f.calls[1][2], { idle_since: 0, idle_minutes: 10 });
  assert.ok(f.traces.some(([e]) => e === "launch.idle_exit"));
});

test("a person's draft in the input box keeps an idle agent; once its task is closed the agent ends without a typed quit (KAI-240)", async () => {
  const f = fake({ quitOutcome: "draft" });
  await f.at(10 * MIN);
  assert.deepEqual(f.kinds(), ["quit"], "not recorded, not terminated");
  f.rows = [candidate({ source: "task_closed" })];
  await f.at(11 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "quit", "record", "terminate"]);
});

test("a new turn restarts the idle clock (the row's state change moves updated_at and revision)", async () => {
  const f = fake();
  await f.at(8 * MIN);
  // The agent got a message and worked; its next turn ended at minute 9.
  f.rows = [candidate({ revision: 7, updated_at: 9 * MIN })];
  await f.at(10 * MIN);
  await f.at(19 * MIN - 1);
  assert.deepEqual(f.calls, []);
  await f.at(19 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record"]);
});

test("not idle: running, a question, a pending agent message, or a dialog never exits", async () => {
  for (const extra of [{ state: "running" }, { state: "waiting_approval" }, { state: "blocked" }, { question: true }, { pending_messages: 1 }]) {
    const f = fake({ rows: [candidate(extra)] });
    await f.at(1_000 * MIN);
    assert.deepEqual(f.calls, [], JSON.stringify(extra));
  }
});

test("an agent message arriving before the deadline holds the exit, and its turn restarts the clock", async () => {
  const f = fake();
  f.rows = [candidate({ pending_messages: 1 })]; // kairos agent message: a resume schedule, pending
  await f.at(10 * MIN);
  assert.deepEqual(f.calls, []);
  // Delivered: the agent ran a turn, which ended at minute 12.
  f.rows = [candidate({ revision: 9, updated_at: 12 * MIN })];
  await f.at(21 * MIN);
  assert.deepEqual(f.calls, []);
  await f.at(22 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record"]);
});

test("typed input restarts the clock; exit-when-done (0 minutes) still waits out the input quiet time", async () => {
  const f = fake();
  f.clock = 9 * MIN;
  f.watcher.touch({ session_id: S, runtime_epoch: 1 });
  await f.at(10 * MIN);
  assert.deepEqual(f.calls, []);
  await f.at(19 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record"]);

  const done = fake({ rows: [candidate({ idle_exit_minutes: 0, updated_at: 5 * MIN })] });
  done.clock = 5 * MIN - 10_000;
  done.watcher.touch({ session_id: S, runtime_epoch: 1 });
  await done.at(5 * MIN);
  assert.deepEqual(done.calls, [], "input 10 s ago holds even an exit-when-done session");
  await done.at(5 * MIN + 50_000);
  assert.deepEqual(done.kinds(), ["quit", "record"]);
  assert.deepEqual(done.calls[1][2], { idle_since: 5 * MIN, idle_minutes: 0 });
});

test("exit-when-done without typed input ends at the first sweep after the turn ends", async () => {
  const f = fake({ rows: [candidate({ idle_exit_minutes: 0, updated_at: 3 * MIN })] });
  await f.at(3 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record"]);
});

test("a quit the agent ignores falls back to the terminate path after the quit wait", async () => {
  const f = fake({ exitOnQuit: false });
  await f.at(10 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record", "terminate"]);
  assert.equal(f.calls[2][2], IDLE_TERMINATE_GRACE_MS);
  assert.ok(f.clock >= 10 * MIN + 15_000, "the quit had its full wait first");
  assert.ok(f.traces.some(([e]) => e === "launch.idle_exit_terminate"));
});

test("a session that changes right before the first byte gets nothing typed, recorded, or terminated", async () => {
  const f = fake();
  const original = f.ports.candidates;
  let n = 0;
  f.ports.candidates = async (now) => {
    n += 1;
    // The sweep sees it idle; by the quit's authorize check a message has started a turn.
    return n === 1 ? original(now) : [candidate({ state: "running", revision: 5 })];
  };
  await f.at(10 * MIN);
  assert.deepEqual(f.calls, [["quit", "/quit", "the session changed state"]]);
});

test("a quit that could not be typed (lease or host trouble) still ends a session that is still idle", async () => {
  const f = fake({ quitOutcome: "not_sent" });
  await f.at(10 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record", "terminate"]);
  assert.equal(f.clock, 10 * MIN, "nothing was typed, so there is no quit wait");
});

test("providers without a typed quit (generic, kimi) go straight to the terminate path", async () => {
  for (const provider of ["generic", "kimi"]) {
    const f = fake({ rows: [candidate({ provider })] });
    await f.at(10 * MIN);
    assert.deepEqual(f.kinds(), ["record", "terminate"], provider);
  }
});

test("an exit recorded before a kairosd restart goes on to terminate at the next sweep", async () => {
  const f = fake({ rows: [candidate({ recorded: true, updated_at: 50 * MIN })] });
  await f.at(1);
  assert.deepEqual(f.kinds(), ["terminate"]);
});

test("sessions without the option never appear, so nothing ever ends them", async () => {
  const f = fake({ rows: [] });
  for (let m = 0; m < 3_000; m += 500) await f.at(m * MIN);
  assert.deepEqual(f.calls, []);
});

test("start arms one sweep timer that re-arms; stop cancels it; a failing read is traced, not thrown", async () => {
  const f = fake();
  f.ports.candidates = async () => { throw new Error("storage closed"); };
  f.watcher.start();
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].at, 15_000);
  f.timers[0].fn();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(f.timers.length, 2, "re-armed after the sweep");
  assert.ok(f.traces.some(([e, fields]) => e === "launch.idle_exit_sweep_failed" && fields.message === "storage closed"));
  f.watcher.stop();
  assert.equal(f.timers[1].live, false);
});

// KAI-189: a closed task's idle agent (source task_closed, 0 minutes) exits when done, and the
// `exited` port reruns that task's worktree cleanup. A session mid-turn is never ended.
test("KAI-189: a closed task's idle agent exits when done and `exited` fires once; a turn that starts first stops it", async () => {
  const row = candidate({ idle_exit_minutes: 0, source: "task_closed", task_id: "t1", updated_at: 2 * MIN });
  const f = fake({ rows: [row] });
  const exited = [];
  f.ports.exited = (c) => exited.push([c.session_id, c.source, c.task_id]);
  await f.at(2 * MIN);
  assert.deepEqual(f.kinds(), ["quit", "record"]);
  assert.deepEqual(exited, [[S, "task_closed", "t1"]]);
  assert.ok(f.traces.some(([e, x]) => e === "launch.idle_exit" && x.source === "task_closed"));

  // Mid-turn by the authorize check: nothing typed, recorded or terminated, and no cleanup rerun.
  const busy = fake({ rows: [row] });
  const none = [];
  busy.ports.exited = (c) => none.push(c.session_id);
  const original = busy.ports.candidates;
  let n = 0;
  busy.ports.candidates = async (now) => ((n += 1) === 1 ? original(now) : [{ ...row, state: "running", revision: 5 }]);
  await busy.at(2 * MIN);
  assert.deepEqual(busy.kinds(), ["quit"]);
  assert.deepEqual(none, []);
});

test("KAI-189: the terminate fallback also reports `exited`", async () => {
  const f = fake({ rows: [candidate({ idle_exit_minutes: 0, source: "task_closed", task_id: "t1", provider: "generic" })] });
  const exited = [];
  f.ports.exited = (c) => exited.push(c.session_id);
  await f.at(1);
  assert.deepEqual(f.kinds(), ["record", "terminate"]);
  assert.deepEqual(exited, [S]);
});
