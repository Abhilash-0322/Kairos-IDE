// KAI-062: the flood gate's stream check (conformance/terminal/flood-e2e.mjs)
// must see every silent loss, and must not call explicit loss silent. The live
// gate needs kairosd and a PTY host (a heavy job); this is its fixture half.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GENERATOR, StreamVerifier, referenceStream } from "../../terminal/flood-e2e.mjs";

const dir = mkdtempSync(join(tmpdir(), "kai062-verifier-"));
const gen = join(dir, "gen.pl");
writeFileSync(gen, GENERATOR);
const ref = referenceStream(gen, "s00", 1 << 19);
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** The reference cut into frames of varied sizes, seq 1, 2, ... */
const frames = [];
for (let at = 0, seq = 1; at < ref.length; seq += 1) {
  const n = 700 + ((seq * 7919) % 9000);
  frames.push([seq, ref.subarray(at, at + n)]);
  at += n;
}
function feed(mutate) {
  const v = new StreamVerifier(ref);
  v.baseline(0);
  for (const [seq, payload] of frames) mutate(v, seq, payload);
  return v.summary();
}

test("the generator is deterministic and ends with its sentinel", () => {
  assert.ok(referenceStream(gen, "s00", 1 << 19).equals(ref));
  assert.match(ref.subarray(-20).toString("latin1"), /FLOOD-DONE s00\r\n$/);
  assert.ok(!referenceStream(gen, "s01", 1 << 19).equals(ref), "seeds differ");
});

test("a clean stream verifies every byte", () => {
  const s = feed((v, seq, p) => v.frame(seq, p));
  assert.equal(s.verified_bytes, ref.length);
  assert.deepEqual([s.silent_gaps, s.mismatches, s.doubled, s.markers], [0, 0, 0, 0]);
  assert.equal(s.reached_reference_end, true);
});

test("a silently dropped frame is a silent seq gap", () => {
  const s = feed((v, seq, p) => { if (seq !== 20) v.frame(seq, p); });
  assert.equal(s.silent_gaps, 1);
});

test("a silently dropped byte inside a run of frames is a mismatch", () => {
  const s = feed((v, seq, p) => v.frame(seq, seq === 20 ? p.subarray(0, p.length - 1) : p));
  assert.equal(s.silent_gaps, 0);
  assert.equal(s.mismatches, 1);
});

test("an altered byte is a mismatch", () => {
  const s = feed((v, seq, p) => { const q = Buffer.from(p); if (seq === 9) q[q.length >> 1] ^= 1; v.frame(seq, q); });
  // The run is found again past the bad byte, so the count may include the relocation attempt.
  assert.ok(s.mismatches >= 1);
  assert.equal(s.silent_gaps, 0);
});

test("a frame delivered twice is counted doubled", () => {
  const s = feed((v, seq, p) => { v.frame(seq, p); if (seq === 12) v.frame(seq, p); });
  assert.equal(s.doubled, 1);
});

test("loss behind an explicit marker is explicit, not silent", () => {
  const s = feed((v, seq, p) => {
    if (seq >= 20 && seq < 30) return;
    if (seq === 30) { v.mark("terminal.resync", { lost_from_seq: 20, lost_through_seq: 29 }); v.baseline(29); }
    v.frame(seq, p);
  });
  assert.deepEqual([s.silent_gaps, s.mismatches], [0, 0]);
  assert.ok(s.explicit_gap_bytes > 0);
  assert.equal(s.reached_reference_end, true);
});

test("after a marker, a run that does not match the reference is still caught", () => {
  const s = feed((v, seq, p) => {
    if (seq === 30) v.mark("E_SEQ_EXPIRED");
    v.frame(seq, seq === 40 ? Buffer.concat([p.subarray(0, 10), p.subarray(11)]) : p);
  });
  assert.equal(s.mismatches, 1);
});
