// The Uint8Array codec (@kairos/ksp/browser) and the Node Buffer API
// (@kairos/ksp) are one implementation: same bytes, same refusals, and the
// Node API still hands out Buffers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import * as web from "@kairos/ksp/browser";

const plain = (bytes) => new Uint8Array(bytes); // A copy that is not a Buffer.
const SESSION = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

function decodeAll(decoder, bytes, chunk) {
  const frames = [];
  for (let at = 0; at < bytes.length; at += chunk) frames.push(...decoder.push(bytes.subarray(at, at + chunk)));
  return frames;
}

test("every valid frame fixture decodes and re-encodes byte-identical on plain Uint8Arrays", () => {
  for (const fixture of ksp.validFrames()) {
    for (const chunk of [fixture.bytes.length, 7]) {
      const decoder = new web.FrameDecoder();
      const frames = decodeAll(decoder, plain(fixture.bytes), chunk);
      assert.equal(frames.length, 1, `${fixture.name} @${chunk}`);
      assert.equal(decoder.buffered, 0);
      const [frame] = frames;
      assert.ok(!Buffer.isBuffer(frame.body), "the browser codec never manufactures a Buffer");
      const again = frame.frameType === web.FRAME_CONTROL
        ? web.encodeControl(web.parseControlBody(frame.body))
        : web.encodeBinary(web.parseBinary(frame.body));
      assert.ok(!Buffer.isBuffer(again));
      assert.deepEqual(Buffer.from(again), fixture.bytes, fixture.name);
    }
  }
});

test("every invalid frame fixture fails the same way on both APIs", () => {
  const outcome = (api, bytes, receiver) => {
    try {
      const frames = new api.FrameDecoder().push(bytes);
      for (const frame of frames) {
        if (frame.frameType !== api.FRAME_BINARY) continue;
        api.checkKspBinary(api.parseBinary(frame.body), receiver);
      }
      return "accepted";
    } catch (error) {
      return `${error.constructor.name}:${error.code}:${error.message}`;
    }
  };
  for (const fixture of ksp.invalidFrames()) {
    const node = outcome(ksp, fixture.bytes, fixture.receiver);
    assert.match(node, /^FrameError:E_FRAME:/, fixture.name);
    assert.equal(outcome(web, plain(fixture.bytes), fixture.receiver), node, fixture.name);
  }
  assert.equal(ksp.FrameError, web.FrameError, "one FrameError class, so instanceof holds across entries");
});

test("the Node API keeps returning Buffers from encoders, decoders, and parsers", () => {
  const control = ksp.encodeControl({ v: 1 });
  assert.ok(Buffer.isBuffer(control));
  const binary = ksp.encodeBinary({ binType: ksp.BIN.output, flags: 0, sessionId: SESSION, runtimeEpoch: 1, position: 2, leaseGen: 0, payload: Buffer.from("hi") });
  assert.ok(Buffer.isBuffer(binary));
  assert.ok(Buffer.isBuffer(ksp.encodeBinaryParts({ binType: ksp.BIN.output, flags: 0, sessionId: SESSION, runtimeEpoch: 1, position: 2, leaseGen: 0 }, 2)));
  // A frame split across chunks is reassembled into a fresh array; it must still be a Buffer.
  const decoder = new ksp.FrameDecoder();
  const frames = [...decoder.push(binary.subarray(0, 10)), ...decoder.push(plain(binary.subarray(10)))];
  assert.equal(frames.length, 1);
  assert.ok(Buffer.isBuffer(frames[0].body));
  const parsed = ksp.parseBinary(plain(frames[0].body));
  assert.ok(Buffer.isBuffer(parsed.payload));
  assert.equal(parsed.payload.toString("utf8"), "hi");
});

test("binary header fields out of range throw RangeError on both APIs, never wrap", () => {
  const base = { binType: web.BIN.input, flags: 0, sessionId: SESSION, runtimeEpoch: 1, position: 1, leaseGen: 1, payload: new Uint8Array(0) };
  for (const bad of [{ runtimeEpoch: -1 }, { runtimeEpoch: 2 ** 32 }, { leaseGen: 2 ** 32 }, { position: -1 }, { position: 1.5 }]) {
    assert.throws(() => web.encodeBinary({ ...base, ...bad }), RangeError, JSON.stringify(bad));
    assert.throws(() => ksp.encodeBinary({ ...base, ...bad, payload: Buffer.alloc(0) }), RangeError, JSON.stringify(bad));
  }
  assert.throws(() => web.encodeBinary({ ...base, sessionId: SESSION.toUpperCase() }), web.FrameError);
  const max = web.parseBinary(web.encodeBinary({ ...base, runtimeEpoch: 2 ** 32 - 1, leaseGen: 2 ** 32 - 1, position: Number.MAX_SAFE_INTEGER }).subarray(web.FRAME_HEADER));
  assert.deepEqual([max.runtimeEpoch, max.leaseGen, max.position, max.sessionId], [2 ** 32 - 1, 2 ** 32 - 1, Number.MAX_SAFE_INTEGER, SESSION]);
});

test("control bodies encode UTF-8 exactly as Buffer did, including lone surrogates", () => {
  for (const message of [{ text: "héllo ✓ 漢字 🚀" }, { text: "\ud800" }, { nested: [1, null, true] }]) {
    const text = JSON.stringify(message);
    const expected = Buffer.from(text, "utf8");
    const frame = web.encodeControl(message);
    assert.deepEqual(Buffer.from(frame.subarray(web.FRAME_HEADER)), expected);
    assert.equal(new DataView(frame.buffer).getUint32(0), expected.length);
  }
  assert.equal(web.parseControlBody(Uint8Array.of(0x7b, 0xff, 0x7d)), undefined, "invalid UTF-8 is refused");
});
