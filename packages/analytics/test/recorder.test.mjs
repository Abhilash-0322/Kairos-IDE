// M10 section 7 fire-and-forget safety and M5 section 3.4 batching, against fake sinks.
// No timing number here is evidence (KAI-041 brief: quiet window only); the assertions are counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { TELEMETRY_LIMITS, UsageRecorder } from "@kairos/analytics";

const event = (i, extra = {}) => ({ id: `e${i}`, ts: 1_700_000_000_000 + i, source: "kairosd", component: "agent_launch", characters: 4 * i, ...extra });

function collectingSink() {
  const batches = [];
  const sink = async (rows) => {
    batches.push(rows);
    return { accepted: rows.length, dropped: [] };
  };
  return { batches, sink };
}

test("defaults are M10 section 7 and M5 section 3.4: 10,000 queued, batches of 200 or 250 ms", () => {
  assert.deepEqual(TELEMETRY_LIMITS, { capacity: 10_000, batchRows: 200, batchMs: 250 });
});

test("a full batch of 200 leaves at once; a partial batch leaves on the timer", async () => {
  const { batches, sink } = collectingSink();
  const recorder = new UsageRecorder(sink);
  for (let i = 0; i < 450; i += 1) recorder.record(event(i));
  await recorder.flush();
  assert.deepEqual(batches.map((b) => b.length), [200, 200, 50]);
  assert.equal(recorder.counters.accepted, 450);
  const timed = collectingSink();
  const r2 = new UsageRecorder(timed.sink, { batchMs: 20 });
  r2.record(event(1));
  assert.equal(timed.batches.length, 0, "one row waits for the timer");
  await sleep(200);
  assert.deepEqual(timed.batches.map((b) => b.length), [1]);
  assert.equal(timed.batches[0][0].estimated_input_tokens, 1);
});

test("M10-C8 (count half): with the sink failing, every record call returns and every row is counted", async () => {
  let calls = 0;
  const recorder = new UsageRecorder(async () => {
    calls += 1;
    throw new Error("injected: analytics store down");
  }, { batchMs: 1 });
  let returned = 0;
  for (let i = 0; i < 1000; i += 1) {
    const r = recorder.record(event(i));
    assert.equal(r, undefined, "record is synchronous and returns nothing to await");
    returned += 1;
  }
  await recorder.flush();
  assert.equal(returned, 1000);
  assert.ok(calls >= 5);
  assert.deepEqual({ ...recorder.counters }, { recorded: 1000, accepted: 0, duplicates: 0, invalid: 0, overflow: 0, rejected: 0, write_failed: 1000 });
});

test("M10-C8 (count half): with the queue full, the oldest rows drop and are counted; record never blocks", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const seen = [];
  const recorder = new UsageRecorder(
    async (rows) => {
      await gate;
      seen.push(...rows.map((r) => r.id));
      return { accepted: rows.length, dropped: [] };
    },
    { capacity: 100, batchRows: 10 },
  );
  // The first 10 rows go in flight and wait on the gate; the next 100 fill the queue.
  for (let i = 0; i < 10; i += 1) recorder.record(event(i));
  await Promise.resolve();
  for (let i = 10; i < 160; i += 1) recorder.record(event(i));
  assert.equal(recorder.depth, 100);
  assert.equal(recorder.counters.overflow, 50);
  release();
  await recorder.flush();
  assert.equal(recorder.counters.accepted, 110);
  assert.deepEqual(seen.slice(0, 10), Array.from({ length: 10 }, (_, i) => `e${i}`));
  assert.equal(seen[10], "e60", "rows e10 to e59 were the oldest queued and dropped");
  assert.equal(seen.at(-1), "e159");
});

test("invalid events, store refusals, and replays are counted apart; a throwing observer never reaches the caller", async () => {
  const drops = [];
  const recorder = new UsageRecorder(
    async (rows) => ({ accepted: rows.length - 2, duplicates: 1, dropped: [{ index: 0, reason: "unknown task_id" }] }),
    {
      onDrop: (kind, rows) => {
        drops.push([kind, rows]);
        throw new Error("observer bug");
      },
    },
  );
  recorder.record(event(1, { prompt: "text must never be accepted" }));
  recorder.record(event(2, { ts: "not a time" }));
  recorder.record(undefined);
  for (let i = 3; i < 8; i += 1) recorder.record(event(i));
  await recorder.flush();
  assert.deepEqual({ ...recorder.counters }, { recorded: 8, accepted: 3, duplicates: 1, invalid: 3, overflow: 0, rejected: 1, write_failed: 0 });
  assert.deepEqual(drops, [["invalid", 1], ["invalid", 1], ["invalid", 1], ["rejected", 1]]);
});

test("close flushes what is queued, then refuses and counts later rows", async () => {
  const { batches, sink } = collectingSink();
  const recorder = new UsageRecorder(sink);
  recorder.record(event(1));
  await recorder.close();
  recorder.record(event(2));
  assert.equal(batches.flat().length, 1);
  assert.equal(recorder.counters.write_failed, 1);
});
