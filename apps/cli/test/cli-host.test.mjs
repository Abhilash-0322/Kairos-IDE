// Outline 1.10 gate rows: the `kairos` CLI against real kairosd and a real
// PTY host. Runs only when KAIROS_PTY_BIN names a host binary. The full
// M4-C6 count (KAIROS_CLI_GATE_N=1000) runs only through `pnpm run heavy`
// (machine safety); the default N keeps a ci:local run short. Faults sit in
// a socket proxy between the CLI and kairosd (fault-proxy.mjs), so kairosd
// runs unmodified. No timing number here is evidence.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { CRASH_LIMIT } from "@kairos/kairosd";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport, trackHost } from "../../../services/kairosd/test/helpers.mjs";
import { cli } from "./fake-kairosd.mjs";
import { faultProxy } from "./fault-proxy.mjs";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN";
const N = Number(process.env.KAIROS_CLI_GATE_N ?? 40);
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * kairosd SIGKILL restarts per gate run. M1 section 5.4: the CRASH_LIMIT-th
 * unclean start within 10 minutes faults kairosd on purpose, so one run on one
 * support folder stays one below it. The kills are spread evenly over the run.
 */
const KILLS = CRASH_LIMIT - 1;
const killAt = new Set(Array.from({ length: KILLS }, (_, k) => Math.floor((N * (k + 1)) / (KILLS + 1))));

async function daemon(t) {
  const support = tempSupport(t);
  const host = {};
  trackHost(t, host);
  let proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  host.pid = proc.trace().find((l) => l.event === "host.start")?.pid;
  const d = {
    support,
    /** SIGKILL kairosd and start it again on the same support folder; the host keeps running (M1 section 7). */
    async restart() {
      proc.child.kill("SIGKILL");
      await proc.exit;
      proc = await startReady(t, support, [], { hostBin: HOST_BIN });
      d.restarts += 1;
    },
    restarts: 0,
  };
  return d;
}

/** Every session record kairosd holds, read from its Phase 0 store (M1 section 2). */
const records = (support) => JSON.parse(readFileSync(join(support, "run", "spike-sessions.json"), "utf8")).sessions;

/** Puts flags before a `--`, so they never become the session's argv. */
const withFlags = (argv, flags) => {
  const at = argv.indexOf("--");
  return at === -1 ? [...argv, ...flags] : [...argv.slice(0, at), ...flags, ...argv.slice(at)];
};
const kairos = (d, proxy, argv, extra = {}) => cli(run, withFlags(argv, ["--support", d.support, "--socket", proxy.path, "--json"]), { sleep: realSleep, ...extra });

test(`1.10 gate, M4-C6 and M1-C12: ${N} CLI create and terminate commands with one fault each never cause a second effect`, { skip, timeout: Math.max(600_000, N * 3_000) }, async (t) => {
  const d = await daemon(t);
  const proxy = await faultProxy(t, socketPath(d.support), dirname(d.support));
  let restarting = Promise.resolve();
  const faults = ["pass", "dropAfterSend", "dropResponse", "concurrent"];
  const created = [];
  const tally = { create: 0, terminate: 0, replayedOnRetry: 0, failedOutcomes: 0, kills: 0 };

  for (let i = 0; i < N; i += 1) {
    const kill = killAt.has(i);
    const fault = kill ? "kill" : faults[i % faults.length];
    const terminate = i % 2 === 1 && created.length > 0;
    if (fault === "kill") {
      tally.kills += 1;
      proxy.modes.push({ kill: () => (restarting = d.restart()) });
    } else if (fault !== "pass" && fault !== "concurrent") proxy.modes.push(fault);

    const argv = terminate
      ? ["session", "terminate", created.at(-1).session_id, "--epoch", String(created.at(-1).runtime_epoch), "--grace-ms", "200"]
      : ["session", "create", "--task", randomUUID(), "--agent", "gate", "--cwd", "/tmp", "--cols", "80", "--rows", "24", "--retries", "15", "--", "/bin/cat"];
    if (terminate) argv.push("--retries", "15");
    let results;
    if (fault === "concurrent") {
      const id = uuidv7();
      results = await Promise.all([kairos(d, proxy, withFlags(argv, ["--command-id", id])), kairos(d, proxy, withFlags(argv, ["--command-id", id]))]);
      assert.deepEqual(results[0].json().response, results[1].json().response, "both concurrent sends got the same body, receipt aside");
    } else {
      results = [await kairos(d, proxy, argv)];
    }
    await restarting;
    for (const r of results) {
      const out = r.json();
      assert.ok(out.status === "done" || out.status === "failed", `${argv[1]} ${fault}: ${r.err}`);
      if (out.attempts > 1) tally.replayedOnRetry += 1;
      if (out.status === "failed") tally.failedOutcomes += 1;
    }
    const first = results[0].json();
    if (terminate) {
      tally.terminate += 1;
      created.pop();
    } else {
      tally.create += 1;
      if (first.status === "done") created.push(first.response.body);
      const task = argv[argv.indexOf("--task") + 1];
      const mine = records(d.support).filter((r) => r.task_id === task);
      assert.ok(mine.length <= 1, `command ${first.command_id} (${fault}) produced ${mine.length} sessions`);
      if (first.status === "done") assert.equal(mine.length, 1);
      else assert.equal(first.response.error.code, "E_SPAWN_FAILED", "a kill before the spawn ends failed with remediation (M1 section 7 row 14)");
    }
  }
  // Every create's task_id names at most one session record: 0 command_ids with more than one spawn.
  const perTask = new Map();
  for (const r of records(d.support)) if (r.agent_id === "gate") perTask.set(r.task_id, (perTask.get(r.task_id) ?? 0) + 1);
  assert.equal([...perTask.values()].filter((n) => n > 1).length, 0);
  assert.equal(tally.kills, KILLS, "every planned kairosd kill ran");
  assert.equal(d.restarts, KILLS, "kairosd came back after every kill");
  t.diagnostic(`gate tally ${JSON.stringify({ ...tally, restarts: d.restarts, proxyFaults: proxy.counts.faults })}`);
  for (const key of created) await kairos(d, proxy, ["session", "terminate", key.session_id, "--epoch", String(key.runtime_epoch), "--grace-ms", "200"]);
});

test("M4-C7 against kairosd: a reused command_id with a changed body or type is refused with no effect", { skip, timeout: 120_000 }, async (t) => {
  const d = await daemon(t);
  const proxy = await faultProxy(t, socketPath(d.support), dirname(d.support));
  const task = randomUUID();
  const first = await kairos(d, proxy, ["session", "create", "--task", task, "--agent", "c7", "--cwd", "/tmp", "--", "/bin/cat"]);
  assert.equal(first.code, EXIT.ok, first.err);
  const id = first.json().command_id;
  for (let i = 0; i < 20; i += 1) {
    const changed = await kairos(d, proxy, ["session", "create", "--task", task, "--agent", "c7", "--cwd", "/tmp", "--command-id", id, "--", "/bin/sh", String(i)]);
    assert.equal(changed.code, EXIT.refused);
    assert.equal(changed.json().response.error.code, "E_IDEMPOTENCY_CONFLICT");
    const otherType = await kairos(d, proxy, ["session", "terminate", first.json().response.body.session_id, "--epoch", "1", "--command-id", id]);
    assert.equal(otherType.json().response.error.code, "E_IDEMPOTENCY_CONFLICT");
  }
  assert.equal(records(d.support).filter((r) => r.task_id === task).length, 1);
  assert.equal(records(d.support).find((r) => r.task_id === task).state, "running", "no terminate ran");
  const replay = await kairos(d, proxy, ["retry", id]);
  assert.equal(replay.code, EXIT.ok, replay.err);
  assert.deepEqual(replay.json().response, first.json().response, "the stored outcome is unchanged");
  await kairos(d, proxy, ["session", "terminate", first.json().response.body.session_id, "--epoch", "1", "--grace-ms", "200"]);
});

test("M4-C10 relayed codes through the CLI against kairosd: E_SESSION_UNKNOWN, E_STALE_EPOCH, E_SPAWN_FAILED, E_LEASE_HELD", { skip, timeout: 120_000 }, async (t) => {
  const d = await daemon(t);
  const proxy = await faultProxy(t, socketPath(d.support), dirname(d.support));
  const unknown = await kairos(d, proxy, ["session", "terminate", randomUUID(), "--epoch", "1"]);
  assert.equal(unknown.json().response.error.code, "E_SESSION_UNKNOWN");
  assert.equal(unknown.json().response.error.retryable, false);
  assert.equal(unknown.code, EXIT.refused);

  const made = await kairos(d, proxy, ["session", "create", "--task", randomUUID(), "--agent", "c10", "--cwd", "/tmp", "--", "/bin/cat"]);
  const key = made.json().response.body;
  const stale = await kairos(d, proxy, ["session", "terminate", key.session_id, "--epoch", "7"]);
  assert.equal(stale.json().response.error.code, "E_STALE_EPOCH");

  const spawn = await kairos(d, proxy, ["session", "create", "--task", randomUUID(), "--agent", "c10", "--cwd", "/tmp", "--", "/nonexistent/kai043"]);
  t.diagnostic(`exec of a missing binary: ${JSON.stringify(spawn.json().response)}`);
  if (spawn.json().status === "failed") {
    assert.equal(spawn.json().response.error.code, "E_SPAWN_FAILED");
    assert.equal(spawn.code, EXIT.failed);
    const again = await kairos(d, proxy, ["retry", spawn.json().command_id]);
    assert.deepEqual(again.json().response, spawn.json().response, "the receipted failure replays");
  }

  const holder = new PassThrough();
  const a = cli(run, ["session", "attach", key.session_id, "--epoch", "1", "--support", d.support, "--socket", proxy.path], { stdin: holder, stdout: new PassThrough().resume() });
  await realSleep(500);
  const second = new PassThrough();
  const b = cli(run, ["session", "attach", key.session_id, "--epoch", "1", "--support", d.support, "--socket", proxy.path], { stdin: second, stdout: new PassThrough().resume() });
  await realSleep(500);
  await kairos(d, proxy, ["session", "terminate", key.session_id, "--epoch", "1", "--grace-ms", "200"]);
  const [ra, rb] = await Promise.all([a, b]);
  assert.match(rb.err, /another view holds the input lease/, "E_LEASE_HELD reached the second view");
  assert.match(ra.err, /session ended/);
});

test("M4-C15 against kairosd: a takeover fences the first CLI view, and none of its later bytes reach the PTY", { skip, timeout: 120_000 }, async (t) => {
  const d = await daemon(t);
  const proxy = await faultProxy(t, socketPath(d.support), dirname(d.support));
  const made = await kairos(d, proxy, ["session", "create", "--task", randomUUID(), "--agent", "c15", "--cwd", "/tmp", "--", "/bin/cat"]);
  assert.equal(made.code, EXIT.ok, made.err);
  const key = made.json().response.body;
  const attachArgs = (extra) => ["session", "attach", key.session_id, "--epoch", "1", "--support", d.support, "--socket", proxy.path, ...extra];
  const outA = new PassThrough().resume();
  const stdinA = new PassThrough();
  const a = cli(run, attachArgs(["--view-id", "a"]), { stdin: stdinA, stdout: outA });
  await realSleep(500);
  stdinA.write("from-a-1\n");
  await realSleep(500);
  const stdinC = new PassThrough();
  const c = cli(run, attachArgs(["--view-id", "c", "--takeover"]), { stdin: stdinC, stdout: new PassThrough().resume() });
  await realSleep(500);
  stdinA.end("from-a-after-takeover\n");
  const ra = await a;
  assert.equal(ra.code, EXIT.refused, ra.err);
  assert.match(ra.err, /E_LEASE_FENCED/);
  stdinC.end("from-c\n");
  const rc = await c;
  assert.equal(rc.code, EXIT.ok, rc.err);

  // Read the session's output back through a third, read-only view: /bin/cat echoes what reached the PTY.
  const chunks = [];
  const reader = cli(run, attachArgs(["--read-only"]), {
    stdin: new PassThrough(),
    stdout: new Writable({ write: (chunk, _e, done) => (chunks.push(Buffer.from(chunk)), done()) }),
  });
  await realSleep(1_000);
  await kairos(d, proxy, ["session", "terminate", key.session_id, "--epoch", "1", "--grace-ms", "200"]);
  await reader;
  const seen = Buffer.concat(chunks).toString();
  assert.match(seen, /from-a-1/);
  assert.match(seen, /from-c/);
  assert.doesNotMatch(seen, /from-a-after-takeover/, "0 bytes from A after C's acquire");
});
