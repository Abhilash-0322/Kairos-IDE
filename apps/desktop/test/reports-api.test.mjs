// KAI-127 lane 5: the pure side of Settings › General › Reports (src/renderer/api/reports.ts):
// Focus Queue's next/last run caption, the Run now periods, M11's params rule, the request
// bodies, and the history split. Build first: pnpm exec tsc -b apps/desktop.
// New York has a DST change on 2026-11-01, so the period math is checked across it.
process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REPORT_KINDS, REPORT_KIND_INFO, captionTime, generateBody, groupReports, listRowText, minuteToTime, outcomeLine, paramsProblem, periodLabel,
  primarySchedule, progressLine, reportErrorText, runParams, runPeriod, runningRun, scheduleBody, scheduleCaption, scheduleSummary, timeToMinute,
} from "../dist/renderer/api/reports.js";

const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min);
const iso = (date) => date.toISOString();

const schedule = (overrides = {}) => ({
  id: "0190a000-0000-7000-8000-000000000001", kind: "user", scope: { type: "all", id: null }, params: {},
  cadence: "daily", at_minute: 480, weekday: null, enabled: true,
  last_run_at: iso(local(2026, 12, 3, 8, 0)), next_run_at: iso(local(2026, 12, 4, 8, 0)), ...overrides,
});

const run = (overrides = {}) => ({
  id: "0190a000-0000-7000-8000-0000000000a1", kind: "user", scope: { type: "all", id: null },
  period: { from: iso(local(2026, 12, 3)), to: iso(local(2026, 12, 4)) }, params: {}, trigger: "on_demand", schedule_id: null,
  phase: "completed", message: "completed", error: null, started_at: iso(local(2026, 12, 4, 9, 30)), updated_at: iso(local(2026, 12, 4, 9, 31)),
  finished_at: iso(local(2026, 12, 4, 9, 31)), artifact: { path: "/s/reports/2026-12-04/r.md", sha256: "a".repeat(64), bytes: 10, data_sha256: null }, unread: true,
  ...overrides,
});

test("every M11 kind has a title and a description", () => {
  assert.deepEqual([...REPORT_KINDS].sort(), ["latency", "performance", "token_usage", "user"]);
  for (const kind of REPORT_KINDS) {
    assert.ok(REPORT_KIND_INFO[kind].title.length > 0);
    assert.ok(REPORT_KIND_INFO[kind].detail.endsWith("."));
  }
});

test("caption time is Focus Queue's EEE MMM d, HH:mm in local time", () => {
  assert.equal(captionTime(local(2026, 12, 4, 8, 0)), "Fri Dec 4, 08:00");
  assert.equal(captionTime(local(2027, 1, 10, 23, 5)), "Sun Jan 10, 23:05");
});

test("schedule caption: next and last run when on, how to turn it on when off", () => {
  assert.equal(scheduleCaption(schedule(), "daily"), "Next run Fri Dec 4, 08:00. Last run Thu Dec 3, 08:00. Each run covers the previous day.");
  assert.equal(scheduleCaption(schedule({ last_run_at: null, cadence: "weekly", weekday: 1, next_run_at: iso(local(2026, 12, 7, 9, 0)) }), "weekly"),
    "Next run Mon Dec 7, 09:00. Each run covers the previous seven days.");
  assert.equal(scheduleCaption(null, "daily"), "Off. Turn it on to schedule a daily run.");
  assert.equal(scheduleCaption(schedule({ enabled: false }), "daily"), "Off. Turn it on to schedule a daily run. Last run Thu Dec 3, 08:00.");
  assert.equal(scheduleCaption(schedule({ next_run_at: "not a time", last_run_at: null }), "daily"), "Each run covers the previous day.");
});

test("check: 2026-12-04 is a Friday in this test's calendar", () => {
  assert.equal(local(2026, 12, 4).getDay(), 5);
});

test("schedule summary names cadence, time, scope, and off", () => {
  assert.equal(scheduleSummary(schedule()), "Daily, 08:00");
  assert.equal(scheduleSummary(schedule({ cadence: "weekly", weekday: 0, at_minute: 1439, scope: { type: "project", id: "x" }, enabled: false })), "Weekly, Sunday 23:59, one project (off)");
});

test("run time converts both ways and refuses what is not a time", () => {
  assert.equal(minuteToTime(0), "00:00");
  assert.equal(minuteToTime(480), "08:00");
  assert.equal(minuteToTime(1439), "23:59");
  assert.equal(timeToMinute("08:00"), 480);
  assert.equal(timeToMinute("7:05"), 425);
  assert.equal(timeToMinute("23:59"), 1439);
  for (const bad of ["24:00", "12:60", "", "8", "08:00:00", "ab:cd"]) assert.equal(timeToMinute(bad), null, bad);
});

test("Run now periods start at local midnight, counting today, and end now; DST days stay whole", () => {
  const now = local(2026, 11, 3, 12, 15);
  const today = runPeriod("today", now);
  assert.equal(today.from, local(2026, 11, 3).getTime());
  assert.equal(today.to, now.getTime());
  const week = runPeriod("7d", now);
  assert.equal(new Date(week.from).getHours(), 0, "midnight across the 2026-11-01 DST change");
  assert.equal(new Date(week.from).getDate(), 28);
  assert.equal(new Date(week.from).getMonth(), 9);
  const month = runPeriod("30d", now);
  assert.equal(new Date(month.from).getHours(), 0);
  assert.equal(new Date(month.from).getDate(), 5);
  assert.ok(month.to - month.from < 366 * 86_400_000);
});

test("period label: one day, a range with exclusive end, or none", () => {
  assert.equal(periodLabel({ from: iso(local(2026, 12, 3)), to: iso(local(2026, 12, 4)) }), "Dec 3");
  assert.equal(periodLabel({ from: iso(local(2026, 11, 27)), to: iso(local(2026, 12, 4)) }), "Nov 27 – Dec 3");
  assert.equal(periodLabel({ from: iso(local(2026, 12, 4)), to: iso(local(2026, 12, 4, 9)) }), "Dec 4");
  assert.equal(periodLabel(null), "No period");
});

test("params follow M11's parseParams rule", () => {
  assert.equal(paramsProblem({}), null);
  assert.equal(paramsProblem({ x_tokens: 800, label: "a", flag: true }), null);
  assert.match(paramsProblem(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 1]))), /at most 16/);
  assert.match(paramsProblem({ XTokens: 1 }), /snake_case/);
  assert.match(paramsProblem({ _x: 1 }), /snake_case/);
  assert.match(paramsProblem({ ["a".repeat(33)]: 1 }), /snake_case/);
  assert.match(paramsProblem({ s: "x".repeat(1025) }), /1,024/);
  assert.match(paramsProblem({ n: Number.NaN }), /text, a number/);
  assert.match(paramsProblem({ o: {} }), /text, a number/);
});

test("Run now params: only token_usage takes the X-token target, a whole number", () => {
  assert.deepEqual(runParams("user", "1200"), { params: {} });
  assert.deepEqual(runParams("token_usage", "  "), { params: {} });
  assert.deepEqual(runParams("token_usage", "1200"), { params: { x_tokens: 1200 } });
  for (const bad of ["abc", "0", "-5", "1.5", "1e400"]) assert.ok("problem" in runParams("token_usage", bad), bad);
});

test("report.generate body: scope all, the chosen period, params only when set", () => {
  const now = local(2026, 12, 4, 10, 0);
  assert.deepEqual(generateBody("cmd", { kind: "latency", period: "today", params: {} }, now),
    { command_id: "cmd", kind: "latency", scope: { type: "all" }, period: { from: local(2026, 12, 4).getTime(), to: now.getTime() } });
  assert.deepEqual(generateBody("cmd", { kind: "token_usage", period: "7d", params: { x_tokens: 900 } }, now).params, { x_tokens: 900 });
});

test("report.schedule_set body: a new one is scope all; an update sends its id and keeps omitted fields", () => {
  assert.deepEqual(scheduleBody("user", null, { cadence: "daily", at_minute: 480, weekday: null, enabled: true }),
    { scope: { type: "all" }, kind: "user", cadence: "daily", at_minute: 480, enabled: true });
  assert.deepEqual(scheduleBody("latency", "id-1", { cadence: "weekly", at_minute: 540, weekday: 3 }),
    { id: "id-1", kind: "latency", cadence: "weekly", at_minute: 540, weekday: 3 });
  assert.equal(scheduleBody("latency", "id-1", { cadence: "weekly", at_minute: 540, weekday: null }).weekday, 1, "weekly always sends a weekday");
  assert.equal("weekday" in scheduleBody("user", "id-1", { cadence: "daily", at_minute: 0, weekday: 4 }), false, "daily never sends one");
});

test("history split: completed reports, then every other run, newest first", () => {
  const a = run({ id: "a", started_at: iso(local(2026, 12, 1)) });
  const b = run({ id: "b", phase: "failed", started_at: iso(local(2026, 12, 2)) });
  const c = run({ id: "c", started_at: iso(local(2026, 12, 3)) });
  const d = run({ id: "d", phase: "running", started_at: iso(local(2026, 12, 4)) });
  const e = run({ id: "e", phase: "interrupted", started_at: iso(local(2026, 11, 30)) });
  const grouped = groupReports([a, b, c, d, e]);
  assert.deepEqual(grouped.reports.map((r) => r.id), ["c", "a"]);
  assert.deepEqual(grouped.runs.map((r) => r.id), ["d", "b", "e"]);
  assert.equal(runningRun([a, b, c, d, e]).id, "d");
  assert.equal(runningRun([a, b]), null);
});

test("the card edits a kind's all-scope schedule with the lowest id, on or off, so the choice is stable; the rest are listed", () => {
  const second = schedule({ id: "0190a000-0000-7000-8000-000000000002" });
  const first = schedule({ id: "0190a000-0000-7000-8000-000000000001", enabled: false });
  const project = schedule({ id: "0190a000-0000-7000-8000-000000000000", scope: { type: "project", id: "p" } });
  const other = schedule({ id: "lat", kind: "latency" });
  const picked = primarySchedule([second, project, first, other], "user");
  assert.equal(picked.primary.id, first.id, "the off one with the lower id, not the enabled one");
  assert.deepEqual(picked.others.map((s) => s.id), [second.id, project.id]);
  assert.equal(primarySchedule([first, second], "user").primary.id, primarySchedule([second, first], "user").primary.id, "order from kairosd does not matter");
  assert.deepEqual(primarySchedule([project], "user"), { primary: null, others: [project] });
  assert.equal(primarySchedule([], "performance").primary, null);
});

test("progress and outcome lines", () => {
  assert.equal(progressLine(run({ phase: "running", message: "reading activity" })), "Reading activity…");
  assert.equal(progressLine(run({ phase: "running", message: "queued" })), "Waiting for another report to finish…");
  assert.equal(progressLine(run({ phase: "running", message: "" })), "Generating…");
  assert.deepEqual(outcomeLine(run()), { text: "Activity report finished Fri Dec 4, 09:31. Open it under Past reports and logs.", failed: false });
  assert.deepEqual(outcomeLine(run({ phase: "failed", message: "failed", error: "Error: disk full\n    at x (y.js:1:1)" })), { text: "Activity report failed: Error: disk full", failed: true });
  assert.deepEqual(outcomeLine(run({ phase: "interrupted", message: "cancelled" })), { text: "Activity report cancelled.", failed: true });
  assert.deepEqual(outcomeLine(run({ phase: "interrupted", message: "coordinator stopped" })), { text: "Activity report stopped: coordinator stopped.", failed: true });
});

test("list rows read kind and phase, then period, start time, and trigger", () => {
  assert.deepEqual(listRowText(run()), { title: "Activity report · Completed", detail: "Dec 3 · Fri Dec 4, 09:30 · run now" });
  assert.deepEqual(listRowText(run({ kind: "latency", phase: "interrupted", trigger: "scheduled", period: null })),
    { title: "Latency report · Stopped", detail: "No period · Fri Dec 4, 09:30 · scheduled" });
});

test("errors become sentences", () => {
  const coded = (code, message) => Object.assign(new Error(message), { code });
  assert.match(reportErrorText(coded("E_UNKNOWN_TYPE", "report.list")), /no reports/);
  assert.match(reportErrorText(coded("E_ROLE_FORBIDDEN", "no")), /cannot change reports/);
  assert.match(reportErrorText(coded("E_IPC_DENIED", "report.list is not on the desktop allowlist")), /does not pass report requests/);
  assert.equal(reportErrorText(coded("E_INVALID_ARGUMENT", "period may cover at most 366 days")), "kairosd refused the request: period may cover at most 366 days");
  assert.equal(reportErrorText(new Error("boom")), "boom");
  assert.equal(reportErrorText("plain"), "plain");
});
