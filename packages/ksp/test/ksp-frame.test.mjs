// M4-C1 at the codec: frames round-trip byte-identical and fail closed.
// services/kairosd/test/ksp-frame.test.mjs sends the same invalid fixtures to
// a running kairosd and checks E_FRAME by connection.error, then a close.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";

function decodeAll(bytes, chunk = bytes.length) {
  const decoder = new ksp.FrameDecoder();
  const frames = [];
  for (let at = 0; at < bytes.length; at += chunk) frames.push(...decoder.push(bytes.subarray(at, at + chunk)));
  return { frames, buffered: decoder.buffered };
}

function reencode(frame) {
  if (frame.frameType === ksp.FRAME_CONTROL) {
    // Control frames re-encode from their parsed JSON: the codec is lossless for every JSON body.
    return ksp.encodeControl(ksp.parseControlBody(frame.body));
  }
  return ksp.encodeBinary(ksp.parseBinary(frame.body));
}

test("M4-C1: every valid frame fixture round-trips byte-identical, whole and split at every chunk size tried", () => {
  const fixtures = ksp.validFrames();
  const kinds = new Set();
  for (const fixture of fixtures) {
    for (const chunk of [fixture.bytes.length, 4096, 7, 1]) {
      if (chunk === 1 && fixture.bytes.length > 70_000) continue; // Byte-at-a-time is covered by the small fixtures.
      const { frames, buffered } = decodeAll(fixture.bytes, chunk);
      assert.equal(frames.length, 1, `${fixture.name} @${chunk}`);
      assert.equal(buffered, 0);
      const frame = frames[0];
      if (frame.frameType === ksp.FRAME_BINARY) {
        const binary = ksp.parseBinary(frame.body);
        ksp.checkKspBinary(binary, binary.binType === ksp.BIN.input ? "daemon" : "client");
        kinds.add(`bin:${binary.binType}`);
      } else {
        kinds.add("control");
      }
      assert.ok(reencode(frame).equals(fixture.bytes), `${fixture.name}: byte-identical after round trip`);
    }
  }
  assert.deepEqual([...kinds].sort(), ["bin:1", "bin:2", "bin:3", "control"], "both frame types and all three KSP bin_types");
  const sizes = fixtures.map((f) => f.bytes.length - 8);
  assert.ok(sizes.includes(ksp.SENT_LIMITS.max_control_body), "a control body at max_control_body");
  assert.ok(sizes.includes(ksp.SENT_LIMITS.max_binary_body), "a binary body at max_binary_body");
  assert.ok(sizes.includes(36), "a binary body with a 0-byte payload");
});

test("M4-C1: every invalid frame fixture fails closed with E_FRAME (at least 12, one per section 4.4 frame row)", () => {
  const fixtures = ksp.invalidFrames();
  assert.ok(fixtures.length >= 12, `${fixtures.length} invalid fixtures`);
  assert.equal(new Set(fixtures.map((f) => f.row)).size, 2, "both M4 section 4.4 frame rows are covered");
  for (const fixture of fixtures) {
    assert.throws(
      () => {
        const { frames } = decodeAll(fixture.bytes);
        for (const frame of frames) {
          if (frame.frameType === ksp.FRAME_BINARY) ksp.checkKspBinary(ksp.parseBinary(frame.body), fixture.receiver);
        }
        // A header that announces more than its limit throws before any body arrives;
        // anything still buffered here would be a frame the decoder accepted.
        if (frames.length === 0) throw new Error("decoder accepted a partial frame without refusing its header");
      },
      (error) => error instanceof ksp.FrameError && error.code === "E_FRAME",
      fixture.name,
    );
  }
});

test("M4-C1: a refused header is refused before its body is read, so framing never resynchronizes", () => {
  const over = ksp.invalidFrames().find((f) => f.name.startsWith("control body_length"));
  assert.throws(() => new ksp.FrameDecoder().push(over.bytes), /exceeds/);
});

test("M4 section 3.1: model frames and the replay bit never cross KSP in either direction", () => {
  for (const binType of [ksp.BIN.model_feed, ksp.BIN.model_reply]) {
    const bytes = ksp.encodeBinary({ binType, flags: 0, sessionId: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtimeEpoch: 1, position: 1, leaseGen: 0, payload: Buffer.alloc(1) });
    const binary = ksp.parseBinary(bytes.subarray(8));
    assert.throws(() => ksp.checkKspBinary(binary, "daemon"), ksp.FrameError);
    assert.throws(() => ksp.checkKspBinary(binary, "client"), ksp.FrameError);
  }
});
