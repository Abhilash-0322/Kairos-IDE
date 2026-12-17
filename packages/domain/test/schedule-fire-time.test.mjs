// KAI-128 lane 2: `kairos schedule` fire-time parsing and flag validation (Focus Queue's
// scheduleFireDate and the add command's checks). `now` and the zone are passed in, so the DST
// cases do not depend on the machine clock or its zone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ScheduleFlagError, retimeFireAt, scheduleFireDate, scheduleTimes, zonedInstant } from "../dist/schedule/index.js";

const NY = "America/New_York";
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;
// 2026-12-03 15:00 EST is 20:00Z.
const NOW = Date.parse("2026-12-03T20:00:00Z");
const fire = (text, now = NOW, zone = NY) => scheduleFireDate(text, now, zone);

test("HH:mm is today while it is ahead, and tomorrow once it has passed", () => {
  assert.equal(iso(fire("16:30")), "2026-12-03T21:30:00.000Z");
  assert.equal(iso(fire("09:00")), "2026-12-04T14:00:00.000Z");
  assert.equal(iso(fire("15:00")), "2026-12-04T20:00:00.000Z", "the same minute as now has passed");
  assert.equal(iso(fire(" 9:05 ")), "2026-12-04T14:05:00.000Z", "whitespace and one-digit hours are accepted");
});

test("HH:mm rejects out-of-range times", () => {
  assert.equal(fire("24:00"), null);
  assert.equal(fire("12:60"), null);
  assert.equal(fire("noon"), null);
});

test("local date-times need to be in the future", () => {
  assert.equal(iso(fire("2026-12-05 08:15")), "2026-12-05T13:15:00.000Z");
  assert.equal(iso(fire("2026-12-05T08:15")), "2026-12-05T13:15:00.000Z");
  assert.equal(fire("2026-12-03 14:59"), null);
  assert.equal(fire("2026-12-03 15:00"), null, "equal to now is not in the future");
  assert.equal(iso(fire("2026-12-03 15:01")), "2026-12-03T20:01:00.000Z");
  assert.equal(fire("2025-01-01 10:00"), null);
});

test("impossible dates and malformed text return null", () => {
  for (const bad of ["2026-02-30 10:00", "2026-13-01 10:00", "2026-12-05 25:00", "2026-12-05", "tomorrow", "", "   ", "2026-12-05 10:00:00", "12-05 10:00", "10", "1:2"]) {
    assert.equal(fire(bad), null, bad);
  }
});

test("ISO 8601 with an offset or Z", () => {
  assert.equal(iso(fire("2026-12-05T08:15:00Z")), "2026-12-05T08:15:00.000Z");
  assert.equal(iso(fire("2026-12-05T08:15:00+09:00")), "2026-12-04T23:15:00.000Z");
  assert.equal(iso(fire("2026-12-05T08:15:00-0500")), "2026-12-05T13:15:00.000Z");
  assert.equal(iso(fire("2026-12-05T08:15Z")), "2026-12-05T08:15:00.000Z");
  assert.equal(iso(fire("2026-12-05T08:15:30.250Z")), "2026-12-05T08:15:30.250Z");
  assert.equal(fire("2026-12-03T19:59:00Z"), null, "past");
  assert.equal(fire("2026-02-30T08:15:00Z"), null);
  assert.equal(fire("2026-12-05T08:15:00"), null, "seconds with no offset are not ISO 8601 with an offset");
});

test("the zone decides what a local time means", () => {
  assert.equal(iso(fire("2026-12-05 08:15", NOW, "Asia/Tokyo")), "2026-12-04T23:15:00.000Z");
  assert.equal(iso(fire("2026-12-05 08:15", NOW, "UTC")), "2026-12-05T08:15:00.000Z");
  // 20:00Z is already Dec 4 05:00 in Tokyo, so 09:00 is still ahead today there.
  assert.equal(iso(fire("09:00", NOW, "Asia/Tokyo")), "2026-12-04T00:00:00.000Z");
  assert.equal(iso(fire("04:00", NOW, "Asia/Tokyo")), "2026-12-04T19:00:00.000Z");
  // Half-hour zone.
  assert.equal(iso(fire("2026-12-05 08:15", NOW, "Asia/Kolkata")), "2026-12-05T02:45:00.000Z");
});

test("spring forward (America/New_York, 2026-03-08): a nonexistent time moves forward", () => {
  const now = Date.parse("2026-03-07T12:00:00Z");
  assert.equal(iso(fire("2026-03-08 02:30", now)), "2026-03-08T07:30:00.000Z", "02:30 EST does not exist; 07:30Z is 03:30 EDT");
  assert.equal(iso(fire("2026-03-08 02:00", now)), "2026-03-08T07:00:00.000Z", "02:00 becomes 03:00 EDT");
  assert.equal(iso(fire("2026-03-08 01:59", now)), "2026-03-08T06:59:00.000Z", "01:59 EST is real");
  assert.equal(iso(fire("2026-03-08 03:00", now)), "2026-03-08T07:00:00.000Z", "03:00 EDT");
  assert.equal(iso(fire("2026-03-08 12:00", now)), "2026-03-08T16:00:00.000Z", "after the change the offset is -4");
  assert.equal(iso(fire("2026-03-07 12:00", Date.parse("2026-03-07T10:00:00Z"))), "2026-03-07T17:00:00.000Z", "the day before is still EST");
});

test("fall back (America/New_York, 2026-11-01): an ambiguous time takes its first occurrence", () => {
  const now = Date.parse("2026-10-31T12:00:00Z");
  assert.equal(iso(fire("2026-11-01 01:30", now)), "2026-11-01T05:30:00.000Z", "the EDT 01:30, not the EST one at 06:30Z");
  assert.equal(iso(fire("2026-11-01 01:00", now)), "2026-11-01T05:00:00.000Z");
  assert.equal(iso(fire("2026-11-01 02:00", now)), "2026-11-01T07:00:00.000Z", "02:00 EST, after the repeated hour");
  assert.equal(iso(fire("2026-11-01 00:30", now)), "2026-11-01T04:30:00.000Z");
});

test("HH:mm across the spring change: tomorrow is a calendar day later, not 24 hours", () => {
  // Sat 2026-03-07 15:00 EST; 09:00 has passed, so it is Sunday 09:00 EDT (13:00Z), 22 hours away.
  const now = Date.parse("2026-03-07T20:00:00Z");
  assert.equal(iso(fire("09:00", now)), "2026-03-08T13:00:00.000Z");
  // Sunday 00:30 EST asking for 02:30 (the gap) gives 03:30 EDT.
  assert.equal(iso(fire("02:30", Date.parse("2026-03-08T05:30:00Z"))), "2026-03-08T07:30:00.000Z");
  // Saturday asking for 02:30 tomorrow lands in the gap and moves forward.
  assert.equal(iso(fire("02:30", now)), "2026-03-08T07:30:00.000Z");
});

test("HH:mm across the fall change", () => {
  // Sat 2026-10-31 15:00 EDT; 09:00 tomorrow is Sunday 09:00 EST (14:00Z), 26 hours away.
  const now = Date.parse("2026-10-31T19:00:00Z");
  assert.equal(iso(fire("09:00", now)), "2026-11-01T14:00:00.000Z");
  // 01:30 tomorrow is the ambiguous hour: first occurrence.
  assert.equal(iso(fire("01:30", now)), "2026-11-01T05:30:00.000Z");
});

test("zonedInstant works at the year boundary and in a zone that skips a day", () => {
  assert.equal(iso(zonedInstant({ year: 2027, month: 1, day: 1, hour: 0, minute: 0 }, NY)), "2027-01-01T05:00:00.000Z");
  // Pacific/Apia skipped 2011-12-30 entirely.
  assert.equal(iso(zonedInstant({ year: 2011, month: 12, day: 31, hour: 0, minute: 0 }, "Pacific/Apia")), "2011-12-30T10:00:00.000Z");
});

// ---- the flags ----

const flags = (more = {}) => ({ resume: false, provider: false, ...more });
const refusal = (f, message, now = NOW) => assert.throws(() => scheduleTimes(f, now, NY), (e) => e instanceof ScheduleFlagError && e.message === message, message);

test("--in adds minutes to now", () => {
  assert.deepEqual(scheduleTimes(flags({ in: "90" }), NOW, NY), { fire_at_ms: NOW + 90 * MIN, repeat_every_ms: null, expires_at_ms: null });
  assert.equal(scheduleTimes(flags({ in: "0.5" }), NOW, NY).fire_at_ms, NOW + 30_000);
  assert.equal(scheduleTimes(flags({ in: "1e1" }), NOW, NY).fire_at_ms, NOW + 10 * MIN);
});

test("--every makes a repeating launch", () => {
  assert.deepEqual(scheduleTimes(flags({ in: "5", every: "1440" }), NOW, NY), { fire_at_ms: NOW + 5 * MIN, repeat_every_ms: 1440 * MIN, expires_at_ms: null });
  assert.equal(scheduleTimes(flags({ at: "16:00", every: "60" }), NOW, NY).repeat_every_ms, 60 * MIN);
});

test("exactly one of --in and --at", () => {
  refusal(flags(), "Give exactly one of --in and --at.");
  refusal(flags({ in: "5", at: "16:00" }), "Give exactly one of --in and --at.");
});

test("--in, --every and --grace-minutes must be greater than 0", () => {
  for (const bad of ["0", "-5", "abc", "", "NaN", "Infinity", "5m", " 5"]) {
    refusal(flags({ in: bad }), "--in must be a number of minutes greater than 0.");
    refusal(flags({ in: "5", every: bad }), "--every must be a number of minutes greater than 0.");
    refusal(flags({ in: "5", resume: true, graceMinutes: bad }), "--grace-minutes must be a number of minutes greater than 0.");
  }
});

test("the fire time must be in the future", () => {
  refusal(flags({ at: "2026-12-03 14:00" }), "The fire time must be in the future, not 2026-12-03 14:00.");
  refusal(flags({ at: "2026-12-03T19:00:00Z" }), "The fire time must be in the future, not 2026-12-03T19:00:00Z.");
  refusal(flags({ at: "soon" }), "The fire time must be HH:mm, yyyy-MM-dd HH:mm, or ISO 8601, not soon.");
});

test("a resume needs exactly one of --latest-at and --grace-minutes, and neither --every nor --provider", () => {
  const message = "Existing-agent resumes are one-shot and require exactly one of --latest-at or --grace-minutes; their provider is pinned automatically.";
  refusal(flags({ in: "5", resume: true }), message);
  refusal(flags({ in: "5", resume: true, latestAt: "23:00", graceMinutes: "10" }), message);
  refusal(flags({ in: "5", resume: true, graceMinutes: "10", every: "60" }), message);
  refusal(flags({ in: "5", resume: true, graceMinutes: "10", provider: true }), message);
});

test("a resume's latest delivery time", () => {
  assert.deepEqual(scheduleTimes(flags({ in: "5", resume: true, graceMinutes: "20" }), NOW, NY), { fire_at_ms: NOW + 5 * MIN, repeat_every_ms: null, expires_at_ms: NOW + 25 * MIN });
  assert.equal(scheduleTimes(flags({ in: "5", resume: true, latestAt: "2026-12-03 15:30" }), NOW, NY).expires_at_ms, NOW + 30 * MIN);
  assert.equal(scheduleTimes(flags({ in: "30", resume: true, latestAt: "2026-12-03 15:30" }), NOW, NY).expires_at_ms, NOW + 30 * MIN, "at the fire time is allowed");
  refusal(flags({ in: "60", resume: true, latestAt: "2026-12-03 15:30" }), "The latest delivery time must be at or after the scheduled fire time.");
  refusal(flags({ in: "5", resume: true, latestAt: "2026-12-03 14:00" }), "The latest delivery time must be a future HH:mm, local date/time, or ISO 8601 value.");
  refusal(flags({ in: "5", resume: true, latestAt: "later" }), "The latest delivery time must be a future HH:mm, local date/time, or ISO 8601 value.");
});

test("--latest-at and --grace-minutes require --resume-agent", () => {
  refusal(flags({ in: "5", latestAt: "23:00" }), "--latest-at and --grace-minutes require --resume-agent.");
  refusal(flags({ in: "5", graceMinutes: "10" }), "--latest-at and --grace-minutes require --resume-agent.");
});

test("retime takes --in or --at, and the fire time must be in the future", () => {
  assert.equal(retimeFireAt({ in: "10" }, NOW, NY), NOW + 10 * MIN);
  assert.equal(iso(retimeFireAt({ at: "2026-12-05 08:15" }, NOW, NY)), "2026-12-05T13:15:00.000Z");
  assert.throws(() => retimeFireAt({}, NOW, NY), /exactly one of --in and --at/);
  assert.throws(() => retimeFireAt({ at: "2020-01-01 00:00" }, NOW, NY), /must be in the future/);
});

test("the default zone is the process's", () => {
  const got = scheduleFireDate("2999-01-01 00:00", NOW);
  assert.ok(got !== null && got > NOW);
});
