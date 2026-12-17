// Pure parts of M11: request validation, schedules, and percentiles.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReportInputError, nextRunAt, parseGenerate, parseSchedule, percentile, scheduledPeriod, summarize } from "@kairos/reports";

process.env.TZ = "America/New_York";

test("parseGenerate validates kind, scope, period, and params", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const ok = parseGenerate({ kind: "user", scope: { type: "all" }, period: { from: "2026-12-01T00:00:00Z" }, params: { x_tokens: 800 } }, now);
  assert.equal(ok.period.to, now);
  assert.deepEqual(ok.scope, { type: "all", id: null });
  assert.equal(parseGenerate({ kind: "latency" }, now).period.from, now - 86_400_000);
  for (const body of [
    { kind: "nope" },
    { kind: "user", scope: { type: "task" } },
    { kind: "user", scope: { type: "all", id: "x" } },
    { kind: "user", period: { from: "2026-12-03T00:00:00Z", to: "2026-12-02T00:00:00Z" } },
    { kind: "user", period: { from: "2024-01-01T00:00:00Z" } },
    { kind: "user", params: { Bad: 1 } },
    { kind: "user", params: { nested: { a: 1 } } },
  ]) assert.throws(() => parseGenerate(body, now), ReportInputError, JSON.stringify(body));
});

test("parseSchedule requires a weekday exactly for weekly schedules", () => {
  assert.equal(parseSchedule({ kind: "user", cadence: "daily", at_minute: 540 }).weekday, null);
  assert.equal(parseSchedule({ kind: "user", cadence: "weekly", at_minute: 540, weekday: 1 }).weekday, 1);
  assert.throws(() => parseSchedule({ kind: "user", cadence: "weekly", at_minute: 540 }), ReportInputError);
  assert.throws(() => parseSchedule({ kind: "user", cadence: "daily", at_minute: 540, weekday: 1 }), ReportInputError);
  assert.throws(() => parseSchedule({ kind: "user", cadence: "daily", at_minute: 1440 }), ReportInputError);
});

test("nextRunAt finds the next local run time; scheduledPeriod covers the previous local day or week", () => {
  // 2026-12-02 is a Wednesday. 09:00 local (EST, UTC-5) = 14:00Z.
  const wed8am = Date.parse("2026-12-02T13:00:00Z");
  assert.equal(new Date(nextRunAt({ cadence: "daily", at_minute: 540, weekday: null }, wed8am)).toISOString(), "2026-12-02T14:00:00.000Z");
  const wed10am = Date.parse("2026-12-02T15:00:00Z");
  assert.equal(new Date(nextRunAt({ cadence: "daily", at_minute: 540, weekday: null }, wed10am)).toISOString(), "2026-12-03T14:00:00.000Z");
  assert.equal(new Date(nextRunAt({ cadence: "weekly", at_minute: 540, weekday: 1 }, wed10am)).toISOString(), "2026-12-07T14:00:00.000Z");
  const day = scheduledPeriod("daily", Date.parse("2026-12-02T14:00:00Z"));
  assert.equal(new Date(day.from).toISOString(), "2026-12-01T05:00:00.000Z");
  assert.equal(new Date(day.to).toISOString(), "2026-12-02T05:00:00.000Z");
  const week = scheduledPeriod("weekly", Date.parse("2026-12-07T14:00:00Z"));
  assert.equal((week.to - week.from) / 86_400_000, 7);
});

test("percentiles are nearest-rank on raw samples", () => {
  const s = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.equal(percentile(s, 0.5), 50);
  assert.equal(percentile(s, 0.95), 95);
  assert.equal(percentile(s, 0.99), 99);
  assert.equal(percentile([7], 0.99), 7);
  assert.equal(percentile([], 0.5), null);
  assert.deepEqual(summarize([3, 1, 2]), { n: 3, p50: 2, p95: 3, p99: 3, min: 1, max: 3 });
});
