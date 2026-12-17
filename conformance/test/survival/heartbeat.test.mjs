// The heartbeat workload and its analyzer (KAI-010 SC2, SC5).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeHeartbeat, countStarts, parseSide } from "../../survival/heartbeat-analyze.mjs";
import { payload } from "../../survival/heartbeat.mjs";

const HEARTBEAT = fileURLToPath(new URL("../../survival/heartbeat.mjs", import.meta.url));

test("heartbeat writes 64 KiB per tick, then one counter line, and records one start", { timeout: 60_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hb-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const side = join(dir, "side");
  const effects = join(dir, "effects");
  const run = spawnSync(process.execPath, [HEARTBEAT, "--side-file", side, "--effects-file", effects, "--duration-ms", "550"], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  });
  assert.equal(run.status, 0, String(run.stderr));
  const { ticks } = parseSide(readFileSync(side, "utf8"));
  // Bounds are loose on purpose: this checks mechanics, and a busy-machine timing is never evidence.
  assert.ok(ticks.length >= 2 && ticks.length <= 8, `${ticks.length} ticks in 550 ms at 100 ms`);
  assert.deepEqual(ticks.map((x) => x.counter), ticks.map((_, i) => i + 1));
  assert.equal(run.stdout.length, ticks.length * 65_536);
  assert.equal(countStarts(effects), 1);
  const beat = analyzeHeartbeat(readFileSync(side, "utf8"));
  assert.ok(beat.maxGapMs < 1_000, `gap ${beat.maxGapMs} ms with a drained pipe`);
});

test("payload is printable lines that name the counter", { timeout: 60_000 }, () => {
  const chunk = payload(42, 65_536);
  assert.equal(chunk.length, 65_536);
  assert.match(chunk.subarray(0, 128).toString("latin1"), /^hb 00000042 00000 x+\r\n$/);
  assert.ok([...chunk].every((b) => b === 0x0d || b === 0x0a || (b >= 0x20 && b < 0x7f)));
});

test("the analyzer finds the largest gap inside the window and counts an open gap to the window end", { timeout: 60_000 }, () => {
  const side = ["1 1000", "2 1100", "3 1200", "4 2500", "5 2600"].join("\n");
  assert.equal(analyzeHeartbeat(side).maxGapMs, 1300);
  assert.equal(analyzeHeartbeat(side, { from: 0, to: 1150 }).maxGapMs, 100);
  // The counter stopped at 2600; a window ending at 5000 must report a 2400 ms stall.
  assert.equal(analyzeHeartbeat(side, { from: 2550, to: 5000 }).maxGapMs, 2400);
});

test("the analyzer flags a counter reset or skip as a discontinuity", { timeout: 60_000 }, () => {
  assert.equal(analyzeHeartbeat("1 0\n2 100\n1 200\n2 300").discontinuities, 1);
  assert.equal(analyzeHeartbeat("1 0\n2 100\n4 200").discontinuities, 1);
  assert.equal(analyzeHeartbeat("1 0\n2 100\n3 200").discontinuities, 0);
});

test("an end line stops the open-gap clock, because the workload exited", { timeout: 60_000 }, () => {
  const beat = analyzeHeartbeat("1 0\n2 100\nend EPIPE 150", { to: 5000 });
  assert.equal(beat.maxGapMs, 100);
  assert.equal(beat.ended.reason, "EPIPE");
});
