// KAI-117 / M11: the Reports group through a real kairosd: report.generate answers the running
// row at once and completes in the background (M11-C1), receipts replay, unread until mark_read
// (C3), cancel ends interrupted (C2), interactive requests stay fast while a report generates
// (C4), schedules run and a missed one catches up once at start (C8), a run left running by an
// exit ends interrupted at the next start (C2), and strict schemas hold on the wire.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { generate as realGenerate } from "@kairos/reports";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Daemons started by the running test; stopped in its finally, before the temp directory goes. */
const live = [];
async function stopAll() {
  while (live.length > 0) await live.pop()();
}

async function boot(t, support, testReports = {}) {
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testReports: { timers: false, resultsRoot: null, ...testReports } });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const ready = await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 });
      ready.client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await c.hello({ token, role: "desktop", capabilities: [] });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    c.close();
    daemon.stop();
    await daemon.stopped;
  };
  live.push(stop);
  return { c, stop };
}

const ok = (response) => {
  assert.equal(response.ok, true, JSON.stringify(response).slice(0, 600));
  return response.body;
};

async function until(read, done, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out; last ${JSON.stringify(v).slice(0, 400)}`);
    await sleep(25);
  }
}

test("report.* end to end: generate, receipts, unread, get with content, cancel, and responsiveness", { timeout: 90_000 }, async (t) => {
  try {
    await endToEnd(t);
  } finally {
    await stopAll();
  }
});

async function endToEnd(t) {
  const support = tempSupport(t);
  const gate = { open: false };
  const slow = async (ctx) => {
    if (ctx.params.slow === true) {
      while (!gate.open) {
        await ctx.pause();
        await sleep(5);
      }
    }
    return realGenerate(ctx);
  };
  const { c } = await boot(t, support, { generate: slow });
  const projectId = ok(await c.request("project.create", { command_id: uuidv7(), name: "Reports wire" })).project_id;
  const task = ok(await c.request("task.create", { command_id: uuidv7(), project_id: projectId, title: "Measure things", key: "RPT-001" }));

  // Generate answers the running row at once, receipted; the same command_id replays it.
  const commandId = uuidv7();
  const body = { command_id: commandId, kind: "user", scope: { type: "project", id: projectId } };
  const first = ok(await c.request("report.generate", body));
  assert.equal(first.report.phase, "running");
  assert.equal(first.existing, false);
  assert.equal(first.receipt.type, "report.generate");
  const replay = ok(await c.request("report.generate", body));
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.report.id, first.report.id);
  const conflict = await c.request("report.generate", { ...body, kind: "latency" });
  assert.equal(conflict.error.code, "E_IDEMPOTENCY_CONFLICT");

  const done = await until(async () => ok(await c.request("report.get", { report_id: first.report.id })).report, (r) => r.phase !== "running");
  assert.equal(done.phase, "completed", done.error ?? "");
  assert.equal(done.unread, true);
  const full = ok(await c.request("report.get", { report_id: first.report.id, content: true }));
  assert.equal(sha(full.markdown), full.report.artifact.sha256);
  assert.equal(full.data.kind, "user");
  assert.equal(full.data.data.totals.tasks, 1);
  assert.match(full.markdown, /RPT-001: Measure things/);
  assert.equal(sha(readFileSync(full.report.artifact.path, "utf8")), full.report.artifact.sha256);

  // Unread until mark_read.
  const listed = ok(await c.request("report.list", { unread_only: true }));
  assert.ok(listed.unread >= 1);
  assert.ok(listed.reports.some((r) => r.id === first.report.id));
  const read = ok(await c.request("report.mark_read", { command_id: uuidv7(), report_id: first.report.id }));
  assert.equal(read.report.unread, false);
  assert.equal(ok(await c.request("report.list", { unread_only: true })).reports.some((r) => r.id === first.report.id), false);

  // Bad input and unknown ids.
  assert.equal((await c.request("report.generate", { command_id: uuidv7(), kind: "user", scope: { type: "task", id: uuidv7() } })).error.code, "E_NOT_FOUND");
  assert.equal((await c.request("report.generate", { command_id: uuidv7(), kind: "user", params: { Bad: 1 } })).error.code, "E_INVALID_ARGUMENT");
  assert.equal((await c.request("report.get", { report_id: uuidv7() })).error.code, "E_NOT_FOUND");

  // A slow report: interactive requests answer while it generates (M11-C4), then cancel (C2).
  const slowRun = ok(await c.request("report.generate", { command_id: uuidv7(), kind: "user", scope: { type: "task", id: task.task_id }, params: { slow: true } }));
  await until(async () => ok(await c.request("report.get", { report_id: slowRun.report.id })).report, (r) => r.message === "generating");
  const latencies = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    ok(await c.request("task.list", { project_id: projectId }));
    latencies.push(performance.now() - t0);
  }
  latencies.sort((a, b) => a - b);
  assert.ok(latencies[18] < 1_000, `task.list p95 ${latencies[18]} ms while a report generates`);
  const cancelled = ok(await c.request("report.cancel", { command_id: uuidv7(), report_id: slowRun.report.id }));
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.report.phase, "interrupted");
  const after = await until(async () => ok(await c.request("report.get", { report_id: slowRun.report.id })).report, (r) => r.phase !== "running");
  assert.equal(after.phase, "interrupted");
  assert.equal(after.artifact, null);
  const again = ok(await c.request("report.cancel", { command_id: uuidv7(), report_id: slowRun.report.id }));
  assert.equal(again.cancelled, false);
  gate.open = true;
}

test("schedules: set, list, run when due, and a run left running at exit ends interrupted at restart", { timeout: 90_000 }, async (t) => {
  try {
    await schedules(t);
  } finally {
    await stopAll();
  }
});

async function schedules(t) {
  const support = tempSupport(t);
  const gate = { open: false };
  const hang = async (ctx) => {
    while (!gate.open) {
      await ctx.pause();
      await sleep(5);
    }
    return realGenerate(ctx);
  };
  const first = await boot(t, support, { generate: hang });
  const set = ok(await first.c.request("report.schedule_set", { command_id: uuidv7(), schedule: { kind: "token_usage", cadence: "daily", at_minute: 0 } }));
  assert.equal(set.schedule.cadence, "daily");
  assert.equal(set.schedule.enabled, true);
  assert.ok(Date.parse(set.schedule.next_run_at) > Date.now());
  const weekly = ok(await first.c.request("report.schedule_set", { command_id: uuidv7(), schedule: { kind: "user", cadence: "weekly", at_minute: 60, weekday: 1 } }));
  assert.equal(ok(await first.c.request("report.schedules", {})).schedules.length, 2);
  ok(await first.c.request("report.schedule_delete", { command_id: uuidv7(), schedule_id: weekly.schedule.id }));
  assert.equal(ok(await first.c.request("report.schedules", {})).schedules.length, 1);
  assert.equal((await first.c.request("report.schedule_delete", { command_id: uuidv7(), schedule_id: weekly.schedule.id })).error.code, "E_NOT_FOUND");
  // A run that is still generating when kairosd stops.
  const stuck = ok(await first.c.request("report.generate", { command_id: uuidv7(), kind: "latency" }));
  await first.stop();

  // Restart with the clock two days ahead: the stuck run is interrupted and the missed schedule runs once.
  gate.open = true;
  const later = () => Date.now() + 2 * 86_400_000;
  const second = await boot(t, support, { now: later });
  const stuckAfter = ok(await second.c.request("report.get", { report_id: stuck.report.id })).report;
  assert.equal(stuckAfter.phase, "interrupted");
  assert.match(stuckAfter.message, /coordinator (stopped|restarted)/);
  const scheduled = await until(async () => ok(await second.c.request("report.list", { kind: "token_usage" })).reports, (rs) => rs.length > 0 && rs.every((r) => r.phase !== "running"));
  assert.equal(scheduled.length, 1, "one catch-up run, not one per missed day");
  assert.equal(scheduled[0].trigger, "scheduled");
  assert.equal(scheduled[0].schedule_id, set.schedule.id);
  assert.equal(scheduled[0].phase, "completed", scheduled[0].error ?? "");
  const sched = ok(await second.c.request("report.schedules", {})).schedules[0];
  assert.ok(Date.parse(sched.next_run_at) > Date.now() + 86_400_000, "next run moved past the restart time");
  assert.notEqual(sched.last_run_at, null);
}
