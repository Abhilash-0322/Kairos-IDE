// SC11's RSS growth rule (conformance/survival/sc11-soak.mjs), without a host.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RSS_LIMIT_KIB_PER_H, parseScheduledWakes, sleepGate, slope } from "../../survival/sc11-soak.mjs";

test("the RSS slope is the least-squares fit in KiB per hour, and needs 3 points", () => {
  assert.equal(slope([[0, 100], [1, 200]]), null, "two points are too few to judge growth");
  assert.equal(slope([[0, 100], [1, 200], [2, 300]]), 100);
  assert.equal(slope([[12, 50_000], [12, 50_000], [12, 50_000]]), null, "no spread in time, no slope");
  // Noisy but flat memory stays far under the limit; steady 2 MiB/h growth does not.
  const flat = Array.from({ length: 720 }, (_, i) => [12 + i / 60, 40_000 + (i % 7) * 30]);
  assert.ok(Math.abs(slope(flat)) < 50);
  const leak = Array.from({ length: 720 }, (_, i) => [12 + i / 60, 40_000 + (i / 60) * 2_048]);
  assert.ok(slope(leak) > RSS_LIMIT_KIB_PER_H);
  assert.equal(RSS_LIMIT_KIB_PER_H, 1_024, "SC11: 1 MiB per hour");
});

test("scheduled wakes parse from pmset -g sched, in local time, with their owner", () => {
  const sched = [
    "Scheduled power events:",
    " [0]  wake at 11/17/2026 04:20:00 by 'pmset'",
    " [1]  wake at 11/16/2026 23:59:00 by 'com.apple.alarm.user-visible-com.apple.donotdisturb.server.ScheduleLifetimeMonitor.timer' User visible: true",
    " [2]  wakepoweron at 11/18/2026 06:00:00 by 'pmset'",
  ].join("\n");
  assert.deepEqual(parseScheduledWakes(sched), [
    { at: new Date(2026, 10, 17, 4, 20, 0).getTime(), owner: "pmset" },
    { at: new Date(2026, 10, 16, 23, 59, 0).getTime(), owner: "com.apple.alarm.user-visible-com.apple.donotdisturb.server.ScheduleLifetimeMonitor.timer" },
    { at: new Date(2026, 10, 18, 6, 0, 0).getTime(), owner: "pmset" },
  ]);
  assert.deepEqual(parseScheduledWakes("Scheduled power events:\n"), []);
});

test("the soak sleeps the Mac only with a pmset-set wake 1 to 60 minutes ahead", () => {
  const now = new Date(2026, 10, 17, 4, 0, 0).getTime();
  const at = (min) => now + min * 60_000;
  assert.deepEqual(sleepGate([{ at: at(20), owner: "pmset" }], now), { sleep: true, wakeAt: at(20) });
  assert.deepEqual(sleepGate([{ at: at(50), owner: "pmset" }, { at: at(20), owner: "pmset" }], now), { sleep: true, wakeAt: at(20) }, "the earliest wake wins");
  for (const [wakes, why] of [
    [[], "no wake at all"],
    [[{ at: at(20), owner: "com.apple.alarm.user-invisible-com.apple.osanalytics.hardhighengagementtimer" }], "a system wake can be a DarkWake"],
    [[{ at: at(0.5), owner: "pmset" }], "under a minute away: the wake could pass before the Mac is asleep"],
    [[{ at: at(-5), owner: "pmset" }], "already past"],
    [[{ at: at(61), owner: "pmset" }], "over an hour away"],
  ]) {
    const gate = sleepGate(wakes, now);
    assert.equal(gate.sleep, false, why);
    assert.match(gate.reason, /sudo pmset schedule wake/);
  }
});
