// KAI-128 lane 3: the Schedule timeline model (@kairos/domain/schedule timeline.ts). Each
// Focus Queue case from Tests/FocusQueueCoreTests/ScheduleTimelineTests.swift and
// ScheduleRunHistoryTests.swift (the pruning and outcome parts) is ported under its FQ name;
// the rest cover Kairos specifics: DST in America/New_York, a viewer zone other than the
// Mac's, weekly reports, anchored repeats, the 500-occurrence cap, and history de-duplication.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_TRACK_ID, BUILDS_TRACK_ID, CLAIMED_DETAIL, ESTIMATED_AGENT_RUN_MS, ESTIMATED_REPORT_RUN_MS, HISTORY_MAX_RECORDS, JOB_KINDS, OCCURRENCE_LIMIT, RUN_OUTCOMES,
  SCHEDULE_RANGES, clipLines, clipTime, clips, cronDescription, groups, historyLines, historyRuns, intervalDescription, jobs, movedFireDate,
  movedStatus, occurrences, outcomeForReportPhase, prunedRuns, rangeLabel, reportTitle, rulerMarks, runEnd, scale, snap, snapMinutes,
  startOfDay, taskInfo, tickMinutes, timeOfDay, wallClock, window, zoneLabel, zoomFactor,
} from "../dist/schedule/index.js";

const NY = "America/New_York";
const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const at = (iso) => Date.parse(iso);
const KINDS = { user: { title: "Activity report" }, token_usage: { title: "Token usage report" } };

const PROJECT_FQ = "0193a6f0-0000-7000-8000-0000000000f0";
const PROJECT_ABC = "0193a6f0-0000-7000-8000-0000000000ab";
const TASK_FOC1 = "0193a6f0-0000-7000-8000-000000000001";
const TASK_ABC2 = "0193a6f0-0000-7000-8000-000000000002";

function launch(id, { task = TASK_FOC1, key = "FOC-1", taskTitle = "Timeline", project = PROJECT_FQ, fire, every = null, state = "pending", title = `Job ${id}` }) {
  return {
    id, action: "launch", task_id: task, task_key: key, task_title: taskTitle, project_id: project, title, prompt: `Do ${id}`,
    provider: "claude", fire_at: new Date(at(fire)).toISOString(), repeat_every_ms: every, expires_at: null, target: null, state,
    claimed_at: null, finished_at: null, outcome_detail: null,
  };
}

function resume(id, { fire, state = "pending", detail = null, claimed = null, finished = null, title = "Continue scheduler" }) {
  return {
    ...launch(id, { fire, state, title }), action: "resume", prompt: "Continue the existing queue.", provider: "codex",
    expires_at: new Date(at(fire) + 15 * MINUTE).toISOString(),
    target: { agent_id: "0193a6f0-7777-7000-8000-000000000007", agent_title: "agent-7", session_id: "0193a6f0-5555-7000-8000-000000000005", provider_session_id: "11111111-2222-4333-8444-555555555555" },
    claimed_at: claimed, finished_at: finished, outcome_detail: detail,
  };
}

const dailyReport = (overrides = {}) => ({ id: "rep-daily", kind: "user", scope: { type: "all", id: null }, cadence: "daily", at_minute: 8 * 60 + 30, weekday: null, enabled: true, ...overrides });

/** FQ `sampleJobs`: a one-shot launch, a 6-hour repeat, and the 08:30 daily report (no decisions in Kairos). */
function sampleInput(now) {
  return {
    schedules: [
      launch("t", { fire: "2026-11-18T20:00:00Z" }),
      launch("r", { task: TASK_ABC2, key: "ABC-2", taskTitle: "Alpha task", project: PROJECT_ABC, fire: "2026-11-18T18:00:00Z", every: 6 * HOUR }),
    ],
    reportSchedules: [dailyReport()],
    reportKinds: KINDS,
    macZone: NY,
    now: at(now),
  };
}
const sampleJobs = (now) => jobs(sampleInput(now));

// ------------------------------------------------------------------ ScheduleTimelineTests.swift

test("FQ collectsJobs: launches and the report with their kinds; disabled reports and finished launches give nothing", () => {
  const list = sampleJobs("2026-11-18T16:00:00Z");
  assert.deepEqual(list.map((j) => j.kind), ["timer", "interval", "cron"]);
  assert.equal(list[0].projectId, PROJECT_FQ);
  assert.equal(list[1].projectId, PROJECT_ABC);
  assert.equal(list[2].taskId, null);
  assert.equal(list[2].trackId, APP_TRACK_ID);
  assert.equal(list[0].title, "Job t");
  assert.equal(list[0].detail, "Do t");
  assert.equal(list[0].expectedMs, ESTIMATED_AGENT_RUN_MS);
  assert.ok(list.every((j) => j.movable));
  const quiet = jobs({ schedules: [launch("done", { fire: "2026-11-18T20:00:00Z", state: "completed" })], reportSchedules: [dailyReport({ enabled: false })], macZone: NY, now: 0 });
  assert.deepEqual(quiet, []);
  // A blank title reads "Agent launch".
  assert.equal(jobs({ schedules: [launch("x", { fire: "2026-11-18T20:00:00Z", title: "  " })] })[0].title, "Agent launch");
});

test("FQ existingAgentResumeLabel: a pending resume has explicit action and target labels; terminal ones are not jobs", () => {
  const list = jobs({ schedules: [resume("resume-1", { fire: "2026-11-18T20:00:00Z" })] });
  assert.equal(list.length, 1);
  const job = list[0];
  assert.deepEqual(job.source, { type: "resume", id: "resume-1" });
  assert.equal(job.kind, "timer");
  assert.equal(job.actionLabel, "Resume existing agent");
  assert.equal(job.targetLabel, "agent-7 · Codex · session 11111111");
  assert.equal(job.projectId, PROJECT_FQ);
  assert.equal(job.trackId, TASK_FOC1);
  assert.ok(job.movable);
  // Without an agent title, the short agent id; without a provider session, the Kairos session.
  const bare = resume("resume-2", { fire: "2026-11-18T20:00:00Z" });
  bare.target = { ...bare.target, agent_title: null, provider_session_id: null };
  assert.equal(jobs({ schedules: [bare] })[0].targetLabel, "0193a6f0 · Codex · session 0193a6f0");
  for (const state of ["claimed", "completed", "failed", "expired"]) {
    assert.deepEqual(jobs({ schedules: [resume("r", { fire: "2026-11-18T20:00:00Z", state })] }), []);
  }
});

test("FQ groupsTracks: lanes by task under each project; the scope filters projects but keeps app jobs", () => {
  const list = sampleJobs("2026-11-18T16:00:00Z");
  const names = { [PROJECT_FQ]: "Focus Queue", [PROJECT_ABC]: "Alpha" };
  const tasks = taskInfo(sampleInput("2026-11-18T16:00:00Z"));
  const all = groups(list, [], null, names, tasks);
  assert.deepEqual(all.map((g) => g.title), ["App", "Alpha", "Focus Queue"]);
  assert.deepEqual(all[0].tracks.map((t) => [t.title, t.subtitle]), [["Kairos", "App jobs"]]);
  const fq = all[2].tracks;
  assert.deepEqual(fq.map((t) => t.id), [TASK_FOC1]);
  assert.equal(fq[0].title, "FOC-1");
  assert.equal(fq[0].subtitle, "Timeline");
  assert.deepEqual(fq[0].jobs.map((j) => j.kind), ["timer"]);
  const scoped = groups(list, [], PROJECT_FQ, names, tasks);
  assert.deepEqual(scoped.map((g) => g.title), ["App", "Focus Queue"]);
});

test("FQ expandsOccurrences: repeats and the daily report inside the window, on the wall clock across DST", () => {
  const list = sampleJobs("2026-11-18T16:00:00Z");
  const win = { start: at("2026-11-18T14:00:00Z"), end: at("2026-11-18T14:00:00Z") + DAY };
  assert.deepEqual(occurrences(list[0], win), [at("2026-11-18T20:00:00Z")]);
  assert.equal(occurrences(list[1], win).length, 4);
  // 08:30 New York is 13:30 UTC; the window starts at 14:00, so tomorrow's run is the only one.
  assert.deepEqual(occurrences(list[2], win), [at("2026-11-19T13:30:00Z")]);
  // Across the November DST change the daily run stays at 08:30 local.
  const dst = { start: at("2026-10-30T04:00:00Z"), end: at("2026-10-30T04:00:00Z") + 4 * DAY };
  const runs = occurrences(list[2], dst);
  assert.deepEqual(runs.map((r) => wallClock(r, NY).hour), [8, 8, 8, 8]);
  assert.equal(runs.at(-1), at("2026-11-02T13:30:00Z"));
});

test("FQ clipsDoNotOverlap: slots end at the lane's next fire; bars span only the expected run; close fires stack", () => {
  const list = sampleJobs("2026-11-18T16:00:00Z");
  const win = { start: at("2026-11-18T14:00:00Z"), end: at("2026-11-18T14:00:00Z") + DAY };
  // FQ's instant job was a decision; Kairos has none, so an instant stand-in at the same time.
  const instant = { ...list[0], id: "instant", source: { type: "launch", id: "instant" }, anchor: at("2026-11-18T18:30:00Z"), expectedMs: 0 };
  const track = { id: TASK_FOC1, title: "FOC-1", subtitle: "", projectId: PROJECT_FQ, taskId: TASK_FOC1, jobs: [instant, list[0]] };
  const placed = clips(track, win);
  assert.deepEqual(placed.map((c) => c.start), [at("2026-11-18T18:30:00Z"), at("2026-11-18T20:00:00Z")]);
  assert.equal(placed[0].end, placed[1].start);
  assert.equal(placed[1].end, win.end);
  assert.equal(runEnd(placed[0]), placed[0].start);
  assert.equal(runEnd(placed[1]), at("2026-11-18T20:30:00Z"));
  assert.equal(list[2].expectedMs, ESTIMATED_REPORT_RUN_MS);
  assert.ok(placed.every((c) => c.row === 0));
  const twin = { ...list[0], id: "launch:twin", source: { type: "launch", id: "twin" }, anchor: at("2026-11-18T20:10:00Z") };
  const crowded = { ...track, jobs: [list[0], twin, instant] };
  const stacked = clips(crowded, win, { minimumGapMs: 30 * MINUTE });
  assert.deepEqual(stacked.map((c) => c.row), [0, 0, 1]);
  assert.equal(stacked[0].end, stacked[1].start);
  assert.equal(stacked[2].end, win.end);
});

test("FQ dragMath: drags snap, shift repeating series, and never land in the past", () => {
  const now = at("2026-11-18T16:00:00Z");
  const list = sampleJobs("2026-11-18T16:00:00Z");
  const fire = (move) => (assert.equal(move.type, "fire"), move.fireAt);
  assert.equal(fire(movedFireDate(list[0], list[0].anchor, at("2026-11-18T21:07:00Z"), 15, now, NY)), at("2026-11-18T21:00:00Z"));
  assert.equal(fire(movedFireDate(list[0], list[0].anchor, at("2026-11-18T10:00:00Z"), 15, now, NY)), now);
  assert.equal(fire(movedFireDate(list[1], at("2026-11-19T06:00:00Z"), at("2026-11-19T07:00:00Z"), 15, now, NY)), at("2026-11-18T19:00:00Z"));
  assert.equal(fire(movedFireDate(list[1], list[1].anchor, at("2026-11-18T08:00:00Z"), 15, now, NY)), at("2026-11-18T20:00:00Z"));
  assert.deepEqual(timeOfDay(at("2026-11-19T14:52:00Z"), 5, NY), { hour: 9, minute: 50 });
  assert.equal(intervalDescription(6 * HOUR), "every 6 hours");
  assert.equal(intervalDescription(90 * MINUTE), "every 90 minutes");
  assert.equal(intervalDescription(DAY), "every day");
  assert.equal(intervalDescription(2 * DAY), "every 2 days");
  assert.equal(intervalDescription(HOUR), "every hour");
  assert.equal(intervalDescription(MINUTE), "every minute");
  assert.deepEqual(SCHEDULE_RANGES.map(rangeLabel), ["2 hours", "1 day", "3 days", "7 days", "14 days"]);
  assert.equal(snapMinutes(200), 5);
  assert.equal(snapMinutes(8), 60);
  assert.equal(snapMinutes(40), 15);
  assert.equal(snapMinutes(15), 30);
  assert.equal(tickMinutes(70), 60);
  assert.equal(tickMinutes(12), 360);
  assert.equal(tickMinutes(2), 1_440);
  assert.equal(tickMinutes(300), 15);
  assert.equal(zoomFactor(0, 16), 1);
  assert.equal(zoomFactor(0.5, 16), 4);
  assert.equal(zoomFactor(1, 16), 16);
});

test("FQ oneDayRangeFillsOneScreenFromNow", () => {
  const now = at("2026-11-24T15:20:00Z");
  const win = window(now, DAY, 2 * DAY, NY);
  assert.equal(win.start, startOfDay(now - 2 * DAY, NY));
  assert.equal(win.start, at("2026-11-22T05:00:00Z"));
  assert.equal(win.end, now + DAY);
  const width = 800;
  const s = scale(width, DAY, 1, 16);
  assert.ok(Math.abs(DAY * s - (width - 16)) < 1e-6);
  assert.ok((now - win.start) * s - 16 > width);
  assert.ok(Math.abs(scale(width, DAY, 4, 16) - 4 * s) < 1e-12);
  assert.equal(window(now, 2 * HOUR, 0, NY).end, now + 2 * HOUR);
});

// ------------------------------------------------------------------ ScheduleRunHistoryTests.swift

const record = (id, { task = TASK_FOC1, scheduled, recorded = scheduled, outcome = "completed" }) => ({
  id, kind: "timer", title: `Run ${id}`, detail: `detail ${id}`, taskId: task, taskKey: task === null ? null : "FOC-9", projectId: task === null ? null : PROJECT_FQ,
  trackId: task ?? APP_TRACK_ID, scheduledAt: at(scheduled), recordedAt: at(recorded), outcome,
});

test("FQ outcomeBasics: outcomes label every past run and map report phases", () => {
  assert.deepEqual(RUN_OUTCOMES, ["completed", "interrupted", "failed", "skipped"]);
  assert.deepEqual(JOB_KINDS, ["timer", "interval", "cron", "build"]);
  assert.equal(outcomeForReportPhase("completed"), "completed");
  assert.equal(outcomeForReportPhase("failed"), "failed");
  assert.equal(outcomeForReportPhase("interrupted"), "interrupted");
  assert.equal(outcomeForReportPhase("running"), null);
  assert.equal(record("a", { scheduled: "2026-11-18T20:00:00Z" }).trackId, TASK_FOC1);
  assert.equal(record("b", { task: null, scheduled: "2026-11-18T20:00:00Z" }).trackId, APP_TRACK_ID);
});

test("FQ storeRoundTrip: pruning drops anything older than two days and keeps the edge", () => {
  const now = at("2026-11-19T16:00:00Z");
  const recent = record("recent", { scheduled: "2026-11-18T16:00:00Z" });
  const stale = record("stale", { scheduled: "2026-11-16T15:00:00Z" });
  assert.deepEqual(prunedRuns([recent, stale], now).map((r) => r.id), ["recent"]);
  const edge = record("edge", { scheduled: "2026-11-17T16:00:00Z" });
  assert.deepEqual(prunedRuns([recent, edge], now).map((r) => r.id), ["edge", "recent"]);
  const extra = record("extra", { task: null, scheduled: "2026-11-19T10:00:00Z" });
  assert.deepEqual(prunedRuns([edge, recent, extra], now).map((r) => r.id), ["edge", "recent", "extra"]);
});

test("FQ storeCap: the history caps at its maximum record count, keeping the newest", () => {
  const now = at("2026-11-19T16:00:00Z");
  const many = Array.from({ length: HISTORY_MAX_RECORDS + 20 }, (_, i) => record(`r${i}`, { scheduled: new Date(now + i * 1000).toISOString() }));
  const loaded = prunedRuns(many, now + DAY);
  assert.equal(loaded.length, HISTORY_MAX_RECORDS);
  assert.equal(loaded[0].id, "r20");
  assert.equal(loaded.at(-1).id, "r319");
});

test("FQ groupsIncludeHistoryOnlyTracks: finished one-shots keep a lane, within the scope", () => {
  const records = [
    record("done", { task: TASK_FOC1, scheduled: "2026-11-18T20:00:00Z" }),
    record("app", { task: null, scheduled: "2026-11-18T21:00:00Z", outcome: "interrupted" }),
  ];
  const tasks = new Map([[TASK_FOC1, { key: "FOC-9", title: "Sweep", projectId: PROJECT_FQ }]]);
  const all = groups([], records, null, { [PROJECT_FQ]: "Focus Queue" }, tasks);
  assert.deepEqual(all.map((g) => g.title), ["App", "Focus Queue"]);
  assert.deepEqual(all[1].tracks.map((t) => t.id), [TASK_FOC1]);
  assert.equal(all[1].tracks[0].title, "FOC-9");
  assert.equal(all[1].tracks[0].subtitle, "Sweep");
  assert.deepEqual(groups([], records, "other", {}, new Map()).map((g) => g.title), ["App"]);
});

test("FQ clipsMixHistoryAndFuture: past scheduled fires yield to recorded history with outcomes", () => {
  const now = at("2026-11-18T16:00:00Z");
  const win = { start: at("2026-11-18T12:00:00Z"), end: at("2026-11-18T12:00:00Z") + DAY };
  const list = jobs({ schedules: [launch("loop", { fire: "2026-11-18T10:00:00Z", every: 4 * HOUR, title: "CI check" })], now });
  assert.equal(list.length, 1);
  const track = { id: TASK_FOC1, title: "FOC-1", subtitle: "CI", projectId: PROJECT_FQ, taskId: TASK_FOC1, jobs: list };
  assert.deepEqual(clips(track, win).map((c) => c.start), ["2026-11-18T14:00:00Z", "2026-11-18T18:00:00Z", "2026-11-18T22:00:00Z", "2026-11-19T02:00:00Z", "2026-11-19T06:00:00Z", "2026-11-19T10:00:00Z"].map(at));
  const ran = record("ran", { scheduled: "2026-11-18T14:05:00Z" });
  const failed = record("oops", { scheduled: "2026-11-18T15:00:00Z", outcome: "failed" });
  const elsewhere = record("elsewhere", { scheduled: "2026-11-17T15:00:00Z" });
  const mixed = clips(track, win, { history: [ran, failed, elsewhere], pastCutoff: now });
  assert.deepEqual(mixed.map((c) => c.start), ["2026-11-18T14:05:00Z", "2026-11-18T15:00:00Z", "2026-11-18T18:00:00Z", "2026-11-18T22:00:00Z", "2026-11-19T02:00:00Z", "2026-11-19T06:00:00Z", "2026-11-19T10:00:00Z"].map(at));
  assert.deepEqual(mixed.map((c) => c.outcome), ["completed", "failed", null, null, null, null, null]);
  assert.ok(!mixed[0].job.movable);
  assert.equal(mixed[0].job.title, "Run ran");
  assert.deepEqual(mixed[0].job.source, { type: "run", id: "ran" });
  assert.ok(!mixed.some((c) => c.job.id === "run:elsewhere"));
});

// ------------------------------------------------------------------ Kairos specifics

test("cron follows New York's wall clock across both 2026 DST changes (March 8 and November 1)", () => {
  const report = jobs({ schedules: [], reportSchedules: [dailyReport({ at_minute: 2 * 60 + 30 })], macZone: NY, now: at("2026-03-06T12:00:00Z") })[0];
  const spring = occurrences(report, { start: at("2026-03-06T05:00:00Z"), end: at("2026-03-11T05:00:00Z") });
  // 02:30 does not exist on March 8; Foundation moves it forward by the gap, to 03:30 EDT.
  assert.deepEqual(spring.map((r) => new Date(r).toISOString()), ["2026-03-06T07:30:00.000Z", "2026-03-07T07:30:00.000Z", "2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z", "2026-03-10T06:30:00.000Z"]);
  assert.deepEqual(spring.map((r) => wallClock(r, NY).hour), [2, 2, 3, 2, 2]);
  const late = jobs({ schedules: [], reportSchedules: [dailyReport({ at_minute: 23 * 60 })], macZone: NY, now: at("2026-10-30T12:00:00Z") })[0];
  const fall = occurrences(late, { start: at("2026-10-30T04:00:00Z"), end: at("2026-11-03T05:00:00Z") });
  assert.deepEqual(fall.map((r) => new Date(r).toISOString()), ["2026-10-31T03:00:00.000Z", "2026-11-01T03:00:00.000Z", "2026-11-02T04:00:00.000Z", "2026-11-03T04:00:00.000Z"]);
  assert.ok(fall.every((r) => wallClock(r, NY).hour === 23));
  // The ambiguous 01:30 on November 1 is its first instant (EDT).
  const early = jobs({ schedules: [], reportSchedules: [dailyReport({ at_minute: 90 })], macZone: NY, now: at("2026-10-31T12:00:00Z") })[0];
  assert.deepEqual(occurrences(early, { start: at("2026-11-01T04:00:00Z"), end: at("2026-11-01T12:00:00Z") }), [at("2026-11-01T05:30:00Z")]);
  // Day starts and snapping stay on the local clock across the change.
  assert.equal(startOfDay(at("2026-11-01T15:00:00Z"), NY), at("2026-11-01T04:00:00Z"));
  assert.equal(startOfDay(at("2026-11-02T15:00:00Z"), NY), at("2026-11-02T05:00:00Z"));
  assert.equal(snap(at("2026-03-08T07:07:00Z"), 15, NY), at("2026-03-08T07:00:00Z"));
});

test("reports run on the Mac's clock while the viewer reads another zone", () => {
  const input = { schedules: [], reportSchedules: [dailyReport({ at_minute: 8 * 60 })], reportKinds: KINDS, macZone: NY, now: at("2026-12-03T15:00:00Z") };
  const report = jobs(input)[0];
  assert.equal(report.cron.zone, NY);
  // The viewer in Tokyo: the window starts at Tokyo's midnight, the fires stay at 08:00 New York.
  const win = window(at("2026-12-03T15:00:00Z"), 2 * DAY, 0, "Asia/Tokyo");
  assert.equal(win.start, at("2026-12-03T15:00:00Z"));
  assert.deepEqual(occurrences(report, win), [at("2026-12-04T13:00:00Z"), at("2026-12-05T13:00:00Z")]);
  // en-US Intl has no short name for Tokyo, so the offset stands in (FQ shows "GMT+9").
  assert.equal(clipTime(at("2026-12-04T13:00:00Z"), "Asia/Tokyo"), "Fri 10:00 PM UTC+9");
  // A drop at 23:00 Tokyo (snapped there) becomes 09:00 on the Mac.
  const move = movedFireDate(report, at("2026-12-04T13:00:00Z"), at("2026-12-04T14:04:00Z"), 15, at("2026-12-03T15:00:00Z"), "Asia/Tokyo");
  assert.deepEqual(move, { type: "cron", at_minute: 9 * 60, weekday: null, at: at("2026-12-04T14:00:00Z") });
  assert.equal(movedStatus(report, move, "Asia/Tokyo"), "Daily activity report now runs daily at 11:00 PM UTC+9.");
  assert.equal(cronDescription(report.cron), "daily at 8:00 AM");
});

test("weekly reports keep only their weekday; a drag can change the weekday on the Mac's clock", () => {
  const weekly = { id: "rep-weekly", kind: "token_usage", scope: { type: "all", id: null }, cadence: "weekly", at_minute: 9 * 60, weekday: 1, enabled: true };
  const now = at("2026-12-03T15:00:00Z"); // Thursday
  const job = jobs({ schedules: [], reportSchedules: [weekly], reportKinds: KINDS, macZone: NY, now })[0];
  assert.equal(job.title, "Weekly token usage report");
  assert.equal(job.anchor, at("2026-12-07T14:00:00Z"));
  const runs = occurrences(job, window(now, 14 * DAY, 2 * DAY, NY));
  assert.deepEqual(runs, [at("2026-12-07T14:00:00Z"), at("2026-12-14T14:00:00Z")]);
  assert.ok(runs.every((r) => wallClock(r, NY).weekday === 1));
  const move = movedFireDate(job, runs[0], at("2026-12-08T19:10:00Z"), 15, now, NY);
  assert.deepEqual(move, { type: "cron", at_minute: 14 * 60 + 15, weekday: 2, at: at("2026-12-08T19:15:00Z") });
  assert.equal(movedStatus(job, move, NY), "Weekly token usage report now runs weekly on Tue at 2:15 PM EST.");
  assert.equal(cronDescription(job.cron), "weekly on Mon at 9:00 AM");
  assert.equal(reportTitle("user", "daily", KINDS), "Daily activity report");
  assert.equal(reportTitle("unknown", null, KINDS), "Report");
});

test("an anchored repeat across the window start keeps its series", () => {
  const job = jobs({ schedules: [launch("a", { fire: "2026-12-01T23:30:00Z", every: DAY })] })[0];
  const win = { start: at("2026-12-03T05:00:00Z"), end: at("2026-12-06T05:00:00Z") };
  assert.deepEqual(occurrences(job, win), [at("2026-12-03T23:30:00Z"), at("2026-12-04T23:30:00Z"), at("2026-12-05T23:30:00Z")]);
  // A fire exactly at the window start is inside it.
  assert.deepEqual(occurrences(job, { start: at("2026-12-03T23:30:00Z"), end: at("2026-12-04T00:00:00Z") }), [at("2026-12-03T23:30:00Z")]);
});

test("occurrences stop at 500 per job", () => {
  const dense = jobs({ schedules: [launch("dense", { fire: "2026-12-01T00:00:00Z", every: MINUTE })] })[0];
  const runs = occurrences(dense, { start: at("2026-12-01T00:00:00Z"), end: at("2026-12-15T00:00:00Z") });
  assert.equal(runs.length, OCCURRENCE_LIMIT);
  assert.equal(runs.at(-1), at("2026-12-01T00:00:00Z") + 499 * MINUTE);
  const report = jobs({ schedules: [], reportSchedules: [dailyReport()], macZone: NY, now: 0 })[0];
  assert.equal(occurrences(report, { start: 0, end: 2000 * DAY }, 3).length, 3);
});

test("history: run rows, finished resumes de-duplicated against them, and scheduled report runs", () => {
  const now = at("2026-12-04T12:00:00Z");
  const sent = resume("s-sent", { fire: "2026-12-04T07:00:00Z", state: "completed", detail: "Sent the scheduled prompt to existing Codex agent agent-7.", claimed: "2026-12-04T07:00:01Z", finished: "2026-12-04T07:00:03Z" });
  const claimed = resume("s-claimed", { fire: "2026-12-04T08:00:00Z", state: "claimed", claimed: "2026-12-04T08:00:01Z" });
  const expired = resume("s-expired", { fire: "2026-12-04T09:00:00Z", state: "expired" });
  const failed = resume("s-failed", { fire: "2026-12-04T10:00:00Z", state: "failed", detail: "Prompt was not sent: the session is not live.", finished: "2026-12-04T10:00:02Z" });
  const pending = resume("s-pending", { fire: "2026-12-04T13:00:00Z" });
  const old = resume("s-old", { fire: "2026-12-01T10:00:00Z", state: "completed", finished: "2026-12-01T10:00:02Z" });
  const runRow = {
    id: "run-1", schedule_id: "s-sent", kind: "timer", title: "Continue scheduler", detail: "Sent (kairosd row).", task_id: TASK_FOC1, task_key: "FOC-1",
    project_id: PROJECT_FQ, scheduled_at: "2026-12-04T07:00:00.000Z", recorded_at: "2026-12-04T07:00:03.000Z", outcome: "completed",
  };
  const reportRun = (id, phase, extra = {}) => ({ id, kind: "user", scope: { type: "all", id: null }, trigger: "scheduled", schedule_id: "rep-daily", phase, message: phase, error: null, started_at: "2026-12-04T13:30:00.000Z", updated_at: "2026-12-04T13:40:00.000Z", ...extra });
  const runs = historyRuns({
    schedules: [sent, claimed, expired, failed, pending, old], runs: [runRow], reportSchedules: [dailyReport()], reportKinds: KINDS,
    reportRuns: [
      reportRun("rr-done", "completed", { started_at: "2026-12-04T08:30:00.000Z", updated_at: "2026-12-04T08:31:00.000Z" }),
      reportRun("rr-fail", "failed", { error: "disk full", started_at: "2026-12-03T13:30:00.000Z", updated_at: "2026-12-03T13:31:00.000Z" }),
      reportRun("rr-running", "running"),
      reportRun("rr-demand", "completed", { trigger: "on_demand" }),
    ],
  }, now);
  assert.deepEqual(runs.map((r) => [r.id, r.outcome]), [
    ["report-rr-fail", "failed"], ["run-1", "completed"], ["scheduled-resume-s-claimed", "interrupted"], ["report-rr-done", "completed"],
    ["scheduled-resume-s-expired", "skipped"], ["scheduled-resume-s-failed", "failed"],
  ]);
  const by = Object.fromEntries(runs.map((r) => [r.id, r]));
  assert.equal(by["scheduled-resume-s-claimed"].detail, CLAIMED_DETAIL);
  assert.equal(by["scheduled-resume-s-claimed"].recordedAt, at("2026-12-04T08:00:01Z"));
  assert.equal(by["scheduled-resume-s-expired"].detail, "Did not run");
  assert.equal(by["scheduled-resume-s-failed"].detail, "Prompt was not sent: the session is not live.");
  assert.equal(by["report-rr-fail"].detail, "disk full");
  assert.equal(by["report-rr-done"].title, "Daily activity report");
  assert.equal(by["report-rr-done"].kind, "cron");
  assert.equal(by["report-rr-done"].trackId, APP_TRACK_ID);
  assert.equal(by["run-1"].trackId, TASK_FOC1);
  // The two-day window drops the December 1 resume.
  assert.ok(!runs.some((r) => r.id === "scheduled-resume-s-old"));
});

test("report placement: task scope joins the task's lane, project scope the project's app lane, all the app lane", () => {
  const now = at("2026-12-03T15:00:00Z");
  const input = {
    schedules: [launch("t", { fire: "2026-12-04T20:00:00Z" })],
    reportSchedules: [
      dailyReport({ id: "r-task", scope: { type: "task", id: TASK_FOC1 } }),
      dailyReport({ id: "r-proj", scope: { type: "project", id: PROJECT_ABC } }),
      dailyReport({ id: "r-all" }),
      dailyReport({ id: "r-unknown", scope: { type: "task", id: "0193a6f0-0000-7000-8000-0000000000ff" } }),
    ],
    reportKinds: KINDS, macZone: NY, now,
  };
  const list = jobs(input);
  const by = Object.fromEntries(list.map((j) => [j.id, j]));
  assert.equal(by["report:r-task"].trackId, TASK_FOC1);
  assert.equal(by["report:r-task"].projectId, PROJECT_FQ);
  assert.equal(by["report:r-proj"].projectId, PROJECT_ABC);
  assert.equal(by["report:r-all"].trackId, APP_TRACK_ID);
  assert.equal(by["report:r-unknown"].trackId, APP_TRACK_ID);
  const names = { [PROJECT_FQ]: "Focus Queue", [PROJECT_ABC]: "Alpha" };
  const all = groups(list, [], null, names, taskInfo(input));
  assert.deepEqual(all.map((g) => [g.title, g.tracks.map((t) => `${t.title}/${t.subtitle}`)]), [
    ["App", ["Kairos/App jobs"]], ["Alpha", ["Kairos/Project jobs"]], ["Focus Queue", ["FOC-1/Timeline"]],
  ]);
  assert.deepEqual(all[2].tracks[0].jobs.map((j) => j.id), ["report:r-task", "launch:t"]);
  assert.deepEqual(groups(list, [], PROJECT_FQ, names, taskInfo(input)).map((g) => g.title), ["App", "Focus Queue"]);
});

test("labels: zone, clip time, and the clip's three lines", () => {
  const winter = at("2026-12-03T15:00:00Z"), summer = at("2026-07-03T15:00:00Z");
  assert.equal(zoneLabel(NY, winter), "EST · UTC−5");
  assert.equal(zoneLabel(NY, summer), "EDT · UTC−4");
  assert.equal(zoneLabel("UTC", winter), "UTC");
  assert.equal(zoneLabel("Asia/Kolkata", winter), "UTC+5:30");
  assert.equal(zoneLabel("America/Los_Angeles", winter), "PST · UTC−8");
  assert.equal(clipTime(at("2026-12-03T07:00:00Z"), NY), "Thu 2:00 AM EST");
  assert.equal(clipTime(at("2026-12-03T17:05:00Z"), NY, { weekday: false, zone: false }), "12:05 PM");
  const [timerJob, repeatJob] = sampleJobs("2026-11-18T16:00:00Z");
  assert.deepEqual(clipLines(timerJob, at("2026-11-18T20:00:00Z"), NY), { when: "Timer · Wed 3:00 PM EST", run: "Run ≈ 3:00 PM – 3:30 PM" });
  assert.equal(clipLines(repeatJob, at("2026-11-18T18:00:00Z"), NY).when, "Repeat · every 6 hours · Wed 1:00 PM EST");
  const res = jobs({ schedules: [resume("x", { fire: "2026-11-18T20:00:00Z" })] })[0];
  assert.equal(clipLines(res, at("2026-11-18T20:00:00Z"), NY).when, "Timer · Resume existing agent · Wed 3:00 PM EST");
  assert.equal(clipLines({ ...timerJob, expectedMs: 0 }, at("2026-11-18T20:00:00Z"), NY).run, "Instant");
  const past = clips({ id: "t", title: "", subtitle: "", projectId: null, taskId: null, jobs: [] }, { start: 0, end: Date.now() },
    { history: [record("h", { scheduled: "2026-11-18T20:00:00Z", outcome: "skipped" })] })[0];
  assert.deepEqual(historyLines(past, "skipped", NY), { when: "Skipped · Wed 3:00 PM EST", run: "detail h" });
  assert.equal(movedStatus(timerJob, { type: "fire", fireAt: at("2026-11-19T07:00:00Z") }, NY), "Job t next runs Thu 2:00 AM EST.");
});

test("ruler marks: midnights are day marks; ticks follow the zoom inside the asked range only", () => {
  const range = { start: at("2026-12-03T03:00:00Z"), end: at("2026-12-03T09:00:00Z") };
  const marks = rulerMarks(range, 70 / HOUR, NY); // 70 px per hour: hourly ticks
  assert.deepEqual(marks.map((m) => [new Date(m.at).toISOString().slice(11, 16), m.isDay]), [
    ["03:00", false], ["04:00", false], ["05:00", true], ["06:00", false], ["07:00", false], ["08:00", false], ["09:00", false],
  ]);
  // Two pixels per hour: only midnights.
  const sparse = rulerMarks({ start: at("2026-12-01T00:00:00Z"), end: at("2026-12-04T00:00:00Z") }, 2 / HOUR, NY);
  assert.ok(sparse.every((m) => m.isDay) && sparse.length === 3);
  // A half-hour zone still marks its own midnights.
  const kolkata = rulerMarks({ start: at("2026-12-02T17:00:00Z"), end: at("2026-12-02T20:00:00Z") }, 70 / HOUR, "Asia/Kolkata");
  assert.ok(kolkata.some((m) => m.isDay && m.at === at("2026-12-02T18:30:00Z")));
});

test("KAI-156: a command schedule and a launch window show in the job's action label; a plain launch has none", () => {
  const now = at("2026-12-07T05:00:00Z");
  const all = jobs({
    schedules: [
      { ...launch("c", { fire: "2026-12-07T07:30:00Z" }), provider: "generic", prompt: "cd /bot && ./gate.sh", window_end: "2026-12-07T08:00:00.000Z", on_late: "skip" },
      { ...launch("n", { fire: "2026-12-07T07:30:00Z", title: "  " }), window_end: "2026-12-07T08:00:00.000Z", on_late: "next_day" },
      { ...launch("g", { fire: "2026-12-07T07:30:00Z", title: "" }), provider: "generic" },
      launch("p", { fire: "2026-12-07T07:30:00Z" }),
    ],
    macZone: NY,
    now,
  });
  const by = (id) => all.find((j) => j.source.id === id);
  assert.equal(by("c").actionLabel, `Run a command (no agent) · latest start ${clipTime(at("2026-12-07T08:00:00Z"), NY)}, then skip`);
  assert.equal(by("c").detail, "cd /bot && ./gate.sh");
  assert.match(by("n").actionLabel, /^latest start .*, then the next day$/);
  assert.equal(by("g").title, "Command");
  assert.equal(by("g").actionLabel, "Run a command (no agent)");
  assert.equal(by("p").actionLabel, null);
});

const NOW = at("2026-12-16T23:45:00.000Z");
// KAI-246: this Mac's heavy builds.
const buildAt = (ms) => new Date(ms).toISOString();
const build = (over = {}) => ({
  id: "b1", title: "iPhone app build", kind: "ios", state: "running", ahead: 0, why: "Puts the change on the phone", task_id: "t1", task_key: "KAI-236", task_title: "Orchestrator",
  project_id: "p1", agent_id: "a1", agent_title: "Lane A", provider: "claude", queued_at: buildAt(NOW - 6 * 60_000), started_at: buildAt(NOW - 5 * 60_000),
  expected_start: buildAt(NOW - 5 * 60_000), expected_end: buildAt(NOW + 3 * 60_000), start_known: true, estimate: "own", ...over,
});
const queuedDrain = (over = {}) => build({
  id: "b2", title: "Drain", kind: "drain", state: "waiting", ahead: 1, why: "Installs merged changes", task_id: null, task_key: null, task_title: null, project_id: null,
  agent_id: null, agent_title: null, provider: null, started_at: null, expected_start: buildAt(NOW + 3 * 60_000), expected_end: buildAt(NOW + 6 * 60_000), ...over,
});

const buildClips = (builds, now) => {
  const list = jobs({ schedules: [], runs: [], reportSchedules: [], builds, now });
  const track = { id: BUILDS_TRACK_ID, title: "", subtitle: "", projectId: null, taskId: null, jobs: list };
  return clips(track, { start: now - HOUR, end: now + HOUR }, { pastCutoff: now }).map((clip) => [clip.job, clip, clipLines(clip.job, clip.start, NY)]);
};

test("KAI-246: a running build draws from its start, though that is in the past; a waiting one names its turn", () => {
  const [[ios, iosClip, iosLines], [drain, , drainLines]] = buildClips([build(), queuedDrain()], NOW);
  assert.deepEqual([ios.trackId, ios.movable, iosClip.start, ios.expectedMs], [BUILDS_TRACK_ID, false, NOW - 5 * MINUTE, 8 * MINUTE]);
  assert.deepEqual([iosLines.when, iosLines.run], ["Running · Claude: Lane A", "≈ 6:40 PM – 6:48 PM"]);
  assert.deepEqual([drain.title, drainLines.when, drainLines.run], ["Drain", "Next · Kairos (Drain now)", "≈ 6:48 PM – 6:51 PM"]);
});

test("KAI-246: a build past its estimate says so and pushes the queue back", () => {
  const late = NOW + 13 * MINUTE; // 10 minutes after the running job should have ended
  const [[ios, , iosLines], [drain]] = buildClips([build(), queuedDrain()], late);
  assert.equal(iosLines.run, "Since 6:40 PM, longer than usual");
  assert.equal(ios.anchor + ios.expectedMs, late);
  assert.equal(drain.anchor, late);
});

test("KAI-246: unknown lengths and starts are never shown as times", () => {
  const line = (b) => buildClips([b], NOW)[0][2].run;
  assert.equal(line(build({ estimate: "none" })), "Since 6:40 PM, no estimate yet");
  assert.equal(line(queuedDrain({ estimate: "none" })), "Starts ≈ 6:48 PM, length unknown");
  assert.equal(line(queuedDrain({ start_known: false, ahead: 3 })), "No start estimate yet");
  assert.equal(buildClips([queuedDrain({ ahead: 3 })], NOW)[0][2].when, "Waiting for 3 jobs · Kairos (Drain now)");
});
