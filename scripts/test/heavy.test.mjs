// The heavy-job wrapper shares ci:local's lock and load gate. These tests use
// a scratch cache, so they never touch the real machine-wide lock.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { enqueue, historyFileFor, queueDirFor, recordRun, tryLock } from "../ci-guard.mjs";
import { parseHeavyArgs, REFUSED } from "../heavy.mjs";

const script = fileURLToPath(new URL("../heavy.mjs", import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-heavy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function heavy(cache, args, extraEnv = {}) {
  const env = { ...process.env, KAIROS_CI_CACHE: cache, ...extraEnv };
  delete env.KAIROS_CI_BACKGROUND;
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env, timeout: 60_000 });
}

test("arguments split at -- and keep the command's own flags", () => {
  const parsed = parseHeavyArgs(["--label", "flood", "--max-wait", "5", "--", "node", "--test", "x.mjs"]);
  assert.equal(parsed.label, "flood");
  assert.equal(parsed.maxWaitMs, 300_000);
  assert.equal(parsed.wait, true);
  assert.equal(parsed.command, "node");
  assert.deepEqual(parsed.args, ["--test", "x.mjs"]);
  assert.deepEqual(parseHeavyArgs(["--no-wait", "cargo", "test"]).args, ["test"]);
  assert.throws(() => parseHeavyArgs(["--no-wait"]), /usage/);
  assert.throws(() => parseHeavyArgs(["--label", "x", "--"]), /usage/);
  assert.throws(() => parseHeavyArgs(["--bogus", "--", "node"]), /unknown flag/);
  // pnpm forwards its own separator: `pnpm run heavy -- --label x -- cmd`.
  const viaPnpm = parseHeavyArgs(["--", "--label", "x", "--", "cmd", "-v"]);
  assert.equal(viaPnpm.label, "x");
  assert.equal(viaPnpm.command, "cmd");
  assert.deepEqual(viaPnpm.args, ["-v"]);
  assert.equal(parseHeavyArgs(["--", "cmd"]).command, "cmd");
});

test("a free machine runs the command, passes its exit code, and frees the lock", (t) => {
  const cache = scratch(t);
  const run = heavy(cache, ["--", process.execPath, "-e", "process.exit(7)"], { KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(run.status, 7, run.stderr);
  assert.match(run.stderr, /lock held/);
  assert.equal(existsSync(join(cache, "ci-local.lock")), false);
});

test("negative control: a held lock refuses to start under --no-wait", (t) => {
  const cache = scratch(t);
  const lock = tryLock(join(cache, "ci-local.lock"), { commit: "held-by-test" });
  t.after(() => lock.release());
  const run = heavy(cache, ["--no-wait", "--", process.execPath, "-e", "process.exit(0)"], { KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(run.status, REFUSED, run.stderr);
  assert.match(run.stderr, /another heavy job holds/);
});

test("negative control: load above the limit refuses to start under --no-wait", (t) => {
  const cache = scratch(t);
  const run = heavy(cache, ["--no-wait", "--", process.execPath, "-e", "process.exit(0)"], { KAIROS_CI_MAX_LOAD: "0" });
  // A load of exactly 0.0 is possible only on an idle machine; skip rather than pass falsely.
  if (run.status === 0) {
    t.skip("1-minute load was 0.0, so the gate could not be exercised");
    return;
  }
  assert.equal(run.status, REFUSED, run.stderr);
  assert.match(run.stderr, /1-minute load .* is above 0/);
  assert.equal(existsSync(join(cache, "ci-local.lock")), false);
});

test("a load-blocked job waits without holding the lock", async (t) => {
  const cache = scratch(t);
  const lockDir = join(cache, "ci-local.lock");
  const { loadavg } = await import("node:os");
  if (loadavg()[0] === 0) {
    t.skip("1-minute load was 0.0, so the gate could not be exercised");
    return;
  }
  const env = { ...process.env, KAIROS_CI_CACHE: cache, KAIROS_CI_MAX_LOAD: "0" };
  delete env.KAIROS_CI_BACKGROUND;
  const child = spawn(process.execPath, [script, "--", process.execPath, "-e", "process.exit(0)"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = new Promise((done) => child.on("close", done));
  // Give the wrapper several load polls, then inspect the lock it must not hold.
  for (let i = 0; i < 50 && !stderr.includes("waiting"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(stderr, /1-minute load .* is above 0; waiting/);
  assert.equal(existsSync(lockDir), false, "a job waiting on load holds no lock");
  child.kill("SIGTERM");
  await closed;
});

test("a heavy command nested inside the job that holds the lock runs instead of deadlocking", (t) => {
  const cache = scratch(t);
  const lock = tryLock(join(cache, "ci-local.lock"), { job: "outer-heavy-job" });
  t.after(() => lock.release());
  const run = heavy(cache, ["--no-wait", "--", process.execPath, "-e", "process.exit(0)"], { KAIROS_CI_MAX_LOAD: "100000", KAIROS_HEAVY_LOCK_PID: String(process.pid) });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /already inside the job that holds/);
  assert.equal(existsSync(join(cache, "ci-local.lock")), true, "the outer job still owns the lock");
});

test("negative control: a marker naming another pid still refuses under --no-wait", (t) => {
  const cache = scratch(t);
  const lock = tryLock(join(cache, "ci-local.lock"), { job: "outer-heavy-job" });
  t.after(() => lock.release());
  const run = heavy(cache, ["--no-wait", "--", process.execPath, "-e", "process.exit(0)"], { KAIROS_CI_MAX_LOAD: "100000", KAIROS_HEAVY_LOCK_PID: String(process.pid + 1) });
  assert.equal(run.status, REFUSED, run.stderr);
  assert.match(run.stderr, /another heavy job holds/);
});

test("the job that holds the lock tells its command which pid that is", (t) => {
  const cache = scratch(t);
  const run = heavy(cache, ["--", process.execPath, "-e", "process.stdout.write(process.env.KAIROS_HEAVY_LOCK_PID ?? 'unset')"], { KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\d+$/);
});

test("waiters take the lock in arrival order: an older live ticket goes first even when the lock is free", (t) => {
  const cache = scratch(t);
  const lockDir = join(cache, "ci-local.lock");
  // The parent test runner is alive and arrived earlier.
  const older = enqueue(lockDir, { job: "older-waiter" }, { now: Date.now() - 60_000, pid: process.ppid });
  t.after(() => older.leave());
  const run = heavy(cache, ["--no-wait", "--", process.execPath, "-e", "process.exit(0)"], { KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(run.status, REFUSED, run.stderr);
  assert.match(run.stderr, /queued ahead: older-waiter/);
  assert.equal(existsSync(lockDir), false, "the free lock was not taken out of turn");
});

test("a dead waiter's ticket is dropped, and a job leaves no ticket behind", (t) => {
  const cache = scratch(t);
  const lockDir = join(cache, "ci-local.lock");
  enqueue(lockDir, { job: "dead-waiter" }, { now: Date.now() - 60_000, pid: 999_999 });
  const run = heavy(cache, ["--no-wait", "--", process.execPath, "-e", "process.exit(0)"], { KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readdirSync(queueDirFor(lockDir)), []);
});

test("KAI-246: a finished job leaves its caller, reason, times and exit code in the history", (t) => {
  const cache = scratch(t);
  const session = "01a20000-0000-7000-8000-000000000246";
  const run = heavy(cache, ["--label", "KAI-246 probe", "--why", "Checks the history", "--", process.execPath, "-e", "process.exit(3)"], { KAIROS_CI_MAX_LOAD: "100000", KAIROS_SESSION_ID: session });
  assert.equal(run.status, 3, run.stderr);
  const lines = readFileSync(historyFileFor(join(cache, "ci-local.lock")), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  const [row] = lines;
  assert.deepEqual({ job: row.job, why: row.why, session: row.session, code: row.code }, { job: "KAI-246 probe", why: "Checks the history", session, code: 3 });
  assert.ok(Date.parse(row.queued) <= Date.parse(row.since) && Date.parse(row.since) <= Date.parse(row.ended));
});

test("KAI-246: a job that never ran leaves no history, and the history stays bounded", (t) => {
  const cache = scratch(t);
  const lockDir = join(cache, "ci-local.lock");
  const held = tryLock(lockDir, { job: "held-by-test" });
  assert.equal(heavy(cache, ["--no-wait", "--", process.execPath, "-e", ""], { KAIROS_CI_MAX_LOAD: "100000" }).status, REFUSED);
  held.release();
  assert.equal(existsSync(historyFileFor(lockDir)), false);
  for (let i = 0; i < 40; i += 1) recordRun(lockDir, { job: `job ${i}` }, 0, { maxBytes: 1_000 });
  const rows = readFileSync(historyFileFor(lockDir), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(rows.length < 40);
  assert.equal(rows.at(-1).job, "job 39", "the newest run is kept");
});
