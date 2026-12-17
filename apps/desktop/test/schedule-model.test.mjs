// KAI-128 lane 4: the Schedule store (src/renderer/schedule/model.ts) against a fake bridge with an
// injected clock. It reads once, then only on kairosd's journal events; an older kairosd is
// `unsupported`, not an error; E_NOT_READY retries; actions update the snapshot.
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeBridge } from "./fake-bridge.mjs";
import { HISTORY_MS, NOT_READY_RETRY_MS, ScheduleModel, recentScheduledRuns, scheduleModelFor } from "../dist/renderer/schedule/model.js";
import { demoSchedules } from "../dist/renderer/mobile/demo-data.js";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const NOW = Date.UTC(2026, 11, 4, 3, 0);
const iso = (ms) => new Date(ms).toISOString();

const reportSchedule = (overrides = {}) => ({
  id: "0190a000-0000-7000-8000-000000000001", kind: "user", scope: { type: "all", id: null }, params: {},
  cadence: "daily", at_minute: 480, weekday: null, enabled: true, last_run_at: null, next_run_at: "2026-12-04T13:00:00.000Z", ...overrides,
});
const reportRun = (overrides = {}) => ({
  id: "0190a000-0000-7000-8000-0000000000a1", kind: "user", scope: { type: "all", id: null }, period: null, params: {}, trigger: "scheduled", schedule_id: null,
  phase: "completed", message: "completed", error: null, started_at: iso(NOW - 3_600_000), updated_at: iso(NOW - 3_500_000), finished_at: iso(NOW - 3_500_000), artifact: null, unread: false, ...overrides,
});

function fixture({ schedule = demoSchedules(NOW), reports = [reportSchedule()], runs = [reportRun()] } = {}) {
  const bridge = new FakeBridge();
  const store = { list: schedule, reports, runs };
  bridge.on("schedule.list", () => store.list);
  bridge.on("report.schedules", () => ({ schedules: store.reports }));
  bridge.on("report.list", () => ({ reports: store.runs, unread: 0 }));
  const delays = [];
  const model = new ScheduleModel(bridge, { now: () => new Date(NOW), delay: async (ms) => { delays.push(ms); } });
  return { bridge, store, model, delays };
}

const types = (bridge) => bridge.calls.map((c) => c.type).sort();

test("attach reads schedule.list (bounded) and the report schedules and runs once, then nothing without an event", async () => {
  const { bridge, model } = fixture();
  model.attach();
  model.attach(); // idempotent: a second entry point attaching sends nothing more
  await settle();
  assert.deepEqual(types(bridge), ["report.list", "report.schedules", "schedule.list"]);
  assert.deepEqual(bridge.callsOf("schedule.list")[0].body, { limit: 60, runs_limit: 80, prompt_chars: 300 });
  assert.deepEqual(bridge.callsOf("report.list")[0].body, { limit: 50 });
  const snap = model.current;
  assert.equal(snap.data.loaded, true);
  assert.equal(snap.data.error, null);
  assert.equal(snap.data.unsupported, false);
  assert.equal(snap.data.schedules.length, 3);
  assert.equal(snap.data.runs.length, 2);
  assert.equal(snap.data.reportSchedules.length, 1);
  assert.equal(snap.data.reportRuns.length, 1);
  assert.equal(snap.scheduledCount, 3, "two pending launches and a pending resume");
  bridge.event("load-1", "task.updated", { type: "task.updated", payload: { task_id: "t1" } });
  await settle();
  assert.equal(bridge.calls.length, 3, "an unrelated event sends no request");
  model.dispose();
});

test("each event type rereads its part: schedule.updated, report.updated, report.schedule_updated, reload_required", async () => {
  const { bridge, store, model } = fixture();
  model.attach();
  await settle();
  bridge.calls.length = 0;
  store.list = { ...store.list, schedules: store.list.schedules.slice(0, 1) };
  bridge.event("load-1", "schedule.updated", { type: "schedule.updated", payload: { schedule_id: "s", state: "completed" } });
  await settle();
  assert.deepEqual(types(bridge), ["schedule.list"]);
  assert.equal(model.current.data.schedules.length, 1);
  assert.equal(model.current.scheduledCount, 1);

  for (const type of ["report.updated", "report.schedule_updated"]) {
    bridge.calls.length = 0;
    bridge.event("load-1", type, { type, payload: {} });
    await settle();
    assert.deepEqual(types(bridge), ["report.list", "report.schedules"], type);
  }

  bridge.calls.length = 0;
  bridge.reloadRequired("load-1", "gap");
  await settle();
  assert.deepEqual(types(bridge), ["report.list", "report.schedules", "schedule.list"]);
  model.dispose();
});

test("a burst of schedule events coalesces into one reread plus one follow-up", async () => {
  const { bridge, model } = fixture();
  model.attach();
  await settle();
  bridge.calls.length = 0;
  for (let i = 0; i < 5; i += 1) bridge.event("load-1", "schedule.updated", { type: "schedule.updated", payload: {} });
  await settle();
  assert.equal(bridge.callsOf("schedule.list").length, 2);
  model.dispose();
});

test("a new list load (reconnect) rereads everything", async () => {
  const { bridge, model } = fixture();
  const listeners = new Set();
  const loads = { subscribe(fn) { listeners.add(fn); fn({ loadId: "load-1" }); return () => listeners.delete(fn); } };
  model.attach(loads);
  await settle();
  bridge.calls.length = 0;
  for (const fn of listeners) fn({ loadId: "load-1" });
  await settle();
  assert.equal(bridge.calls.length, 0, "the same load sends nothing");
  for (const fn of listeners) fn({ loadId: "load-2" });
  await settle();
  assert.deepEqual(types(bridge), ["report.list", "report.schedules", "schedule.list"]);
  model.dispose();
});

test("an older kairosd (E_UNKNOWN_TYPE for schedule.list) is unsupported, not an error, and report schedules still show", async () => {
  const { bridge, model } = fixture();
  bridge.handlers.delete("schedule.list"); // the fake answers E_UNKNOWN_TYPE, as kairosd does for an unregistered type
  model.attach();
  await settle();
  const { data } = model.current;
  assert.equal(data.loaded, true);
  assert.equal(data.unsupported, true);
  assert.equal(data.error, null);
  assert.deepEqual(data.schedules, []);
  assert.equal(data.reportSchedules.length, 1);
  assert.equal(model.current.scheduledCount, 0);
  model.dispose();
});

test("E_NOT_READY retries at 1, 2, then 4 s; other failures are inline errors", async () => {
  const { bridge, model, delays } = fixture();
  let n = 0;
  bridge.on("schedule.list", () => (++n < 3 ? Object.assign(new Error("starting"), { code: "E_NOT_READY" }) : demoSchedules(NOW)));
  model.attach();
  await settle();
  assert.deepEqual(delays, [NOT_READY_RETRY_MS[0], NOT_READY_RETRY_MS[1]]);
  assert.equal(model.current.data.schedules.length, 3);
  model.dispose();

  const failing = fixture();
  failing.bridge.on("schedule.list", () => Object.assign(new Error("disk full"), { code: "E_STORAGE" }));
  failing.model.attach();
  await settle();
  assert.equal(failing.model.current.data.loaded, true);
  assert.equal(failing.model.current.data.error, "disk full");
  failing.model.dispose();
});

test("a connection that may not read reports (phone, demo) shows schedules with no error", async () => {
  const { bridge, model } = fixture();
  for (const type of ["report.schedules", "report.list"]) bridge.on(type, () => Object.assign(new Error("needs more access"), { code: "E_ACCESS_LEVEL" }));
  model.attach();
  await settle();
  assert.equal(model.current.data.error, null);
  assert.equal(model.current.data.schedules.length, 3);
  assert.deepEqual(model.current.data.reportSchedules, []);
  model.dispose();
});

test("scheduled report runs: only trigger scheduled, from the last 2 days, newest first", () => {
  const runs = [
    reportRun({ id: "a", started_at: iso(NOW - 3_600_000), finished_at: iso(NOW - 3_000_000) }),
    reportRun({ id: "b", trigger: "on_demand" }),
    reportRun({ id: "c", started_at: iso(NOW - HISTORY_MS - 7_200_000), finished_at: iso(NOW - HISTORY_MS - 3_600_000) }),
    reportRun({ id: "d", started_at: iso(NOW - 60_000), finished_at: null, phase: "running" }),
  ];
  assert.deepEqual(recentScheduledRuns(runs, NOW).map((r) => r.id), ["d", "a"]);
});

test("actions: retime and cancel send their bodies and update the snapshot; a report retime sends report.schedule_set", async () => {
  const { bridge, model } = fixture();
  const [launch] = demoSchedules(NOW).schedules;
  bridge.on("schedule.retime", (body) => ({ schedule: { ...launch, fire_at: body.fire_at, revision: 2 }, receipt: {} }));
  bridge.on("schedule.cancel", (body) => ({ schedule: { ...launch, id: body.schedule_id }, receipt: {} }));
  bridge.on("report.schedule_set", (body) => ({ schedule: reportSchedule({ at_minute: body.schedule.at_minute }) }));
  model.attach();
  await settle();
  const at = NOW + 7_200_000;
  const retimed = await model.actions.retime(launch.id, at);
  assert.equal(retimed.ok, true);
  const rt = bridge.callsOf("schedule.retime")[0].body;
  assert.match(rt.command_id, UUIDV7);
  assert.equal(rt.schedule_id, launch.id);
  assert.equal(rt.fire_at, iso(at));
  assert.equal(model.current.data.schedules.find((s) => s.id === launch.id).fire_at, iso(at));

  const cancelled = await model.actions.cancel(launch.id);
  assert.equal(cancelled.ok, true);
  assert.deepEqual(Object.keys(bridge.callsOf("schedule.cancel")[0].body).sort(), ["command_id", "schedule_id"]);
  assert.equal(model.current.data.schedules.some((s) => s.id === launch.id), false);
  assert.equal(model.current.scheduledCount, 2);

  const moved = await model.actions.retimeReport("0190a000-0000-7000-8000-000000000001", 150, null);
  assert.equal(moved.ok, true);
  const rs = bridge.callsOf("report.schedule_set")[0].body;
  assert.match(rs.command_id, UUIDV7);
  assert.deepEqual(rs.schedule, { id: "0190a000-0000-7000-8000-000000000001", kind: "user", cadence: "daily", at_minute: 150 });
  assert.equal(model.current.data.reportSchedules[0].at_minute, 150);
  const gone = await model.actions.retimeReport("nope", 1, null);
  assert.equal(gone.ok, false);
  model.dispose();
});

test("page visibility is shared state: one entry point opens it, every subscriber sees it", () => {
  const { model } = fixture();
  let notified = 0;
  const off = model.subscribe(() => { notified += 1; });
  assert.equal(model.getSnapshot().pageOpen, false);
  model.togglePage();
  assert.equal(model.getSnapshot().pageOpen, true);
  model.setPageOpen(true);
  assert.equal(notified, 1, "no change, no notification");
  model.togglePage();
  assert.equal(model.getSnapshot().pageOpen, false);
  off();
  const bridge = new FakeBridge();
  assert.equal(scheduleModelFor(bridge), scheduleModelFor(bridge), "one store per bridge");
});
