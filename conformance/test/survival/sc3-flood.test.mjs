// SC3's stream checker (conformance/survival/sc3-flood.mjs), without a host:
// a reconstructed heartbeat stream passes only when every frame follows the
// last one and every line follows the last line, unless an explicit marker
// came between.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamCheck } from "../../survival/sc3-flood.mjs";
import { payload } from "../../survival/heartbeat.mjs";

// The PTY turns "\n" into "\r\n", so the checker must accept "\r\r\n" too.
const tty = (buffer) => Buffer.from(buffer.toString("latin1").replaceAll("\n", "\r\n"), "latin1");
const ticks = (from, to) => Buffer.concat(Array.from({ length: to - from + 1 }, (_, i) => tty(payload(from + i, 65_536))));
const frames = (bytes, size, startSeq) => Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => [startSeq + i, bytes.subarray(i * size, (i + 1) * size)]);

test("a continuous stream split at arbitrary frame edges checks clean", () => {
  const c = new StreamCheck("paced", { lines: true });
  for (const [seq, bytes] of frames(ticks(1, 3), 7_777, 10)) c.frame(seq, bytes);
  assert.deepEqual([c.silentGaps, c.lineErrors, c.markers], [[], [], []]);
  assert.equal(c.lines, 3 * 512, "each 64 KiB tick is exactly 512 complete 128-byte lines");
});

test("a missing frame with no marker is a silent gap", () => {
  const c = new StreamCheck("paced", { lines: true });
  const all = frames(ticks(1, 2), 4_096, 1);
  for (const [seq, bytes] of all.filter(([seq]) => seq !== 5)) c.frame(seq, bytes);
  assert.equal(c.silentGaps.length, 1);
  assert.deepEqual(c.silentGaps[0], { after: 4, got: 6 });
});

test("an explicit marker starts a new baseline, so the loss it states is not silent", () => {
  const c = new StreamCheck("paced", { lines: true });
  for (const [seq, bytes] of frames(ticks(1, 1), 4_096, 1)) c.frame(seq, bytes);
  c.mark("E_SEQ_EXPIRED", { after_seq: 16 });
  for (const [seq, bytes] of frames(ticks(9, 10), 4_096, 400)) c.frame(seq, bytes);
  assert.deepEqual([c.silentGaps.length, c.lineErrors.length, c.markers.length], [0, 0, 1]);
});

test("frames in order but lines out of order are caught", () => {
  const c = new StreamCheck("paced", { lines: true });
  const bytes = Buffer.concat([ticks(1, 1), ticks(3, 3)]);
  for (const [seq, chunk] of frames(bytes, 8_192, 1)) c.frame(seq, chunk);
  assert.equal(c.silentGaps.length, 0);
  assert.deepEqual(c.lineErrors[0], { seq: 9, expected: [2, 0], got: [3, 0] });
});

test("a replayed frame already held is ignored, not counted as a gap", () => {
  const c = new StreamCheck("flood", { lines: false });
  c.frame(1, Buffer.from("a"));
  c.frame(2, Buffer.from("b"));
  c.frame(2, Buffer.from("b"));
  c.frame(3, Buffer.from("c"));
  assert.deepEqual([c.silentGaps.length, c.frames], [0, 3]);
});
