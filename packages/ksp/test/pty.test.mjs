// Unit tests for the M2 section 4 codec and the closed-subset schema validator.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pty } from "@kairos/ksp";

const KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("binary frames round-trip and keep the payload opaque", () => {
  const payload = Buffer.from([0xe6, 0xbc]);
  const bytes = pty.encodeBinary({ binType: pty.BIN.output, flags: 0, sessionId: KEY, runtimeEpoch: 7, position: 2 ** 40, leaseGen: 0, payload });
  const [frame] = new pty.FrameDecoder().push(bytes);
  assert.equal(frame.frameType, pty.FRAME_BINARY);
  const parsed = pty.parseBinary(frame.body);
  assert.deepEqual([parsed.sessionId, parsed.runtimeEpoch, parsed.position], [KEY, 7, 2 ** 40]);
  assert.ok(parsed.payload.equals(payload), "a split UTF-8 sequence stays intact");
});

test("the decoder reassembles frames split at any byte and rejects bad headers", () => {
  const bytes = Buffer.concat([pty.encodeControl({ a: 1 }), pty.encodeControl({ b: 2 })]);
  const decoder = new pty.FrameDecoder();
  const frames = [];
  for (const byte of bytes) {
    frames.push(...decoder.push(Buffer.from([byte])));
  }
  assert.deepEqual(frames.map((f) => pty.parseControlBody(f.body)), [{ a: 1 }, { b: 2 }]);
  const bad = Buffer.from(bytes);
  bad[5] = 1;
  assert.throws(() => new pty.FrameDecoder().push(bad), pty.FrameError);
  const huge = Buffer.alloc(8);
  huge.writeUInt32BE(pty.LIMITS.max_control_body + 1, 0);
  huge[4] = pty.FRAME_CONTROL;
  assert.throws(() => new pty.FrameDecoder().push(huge), /exceeds/);
});

test("binary rules: direction, flags, reserved, and lease_gen", () => {
  const base = { flags: 0, sessionId: KEY, runtimeEpoch: 1, position: 1, leaseGen: 0, payload: Buffer.alloc(1) };
  const body = (fields) => pty.encodeBinary({ ...base, ...fields }).subarray(8);
  assert.throws(() => pty.checkBinaryRules(pty.parseBinary(body({ binType: pty.BIN.output })), [pty.BIN.input]), /wrong direction/);
  assert.throws(() => pty.checkBinaryRules(pty.parseBinary(body({ binType: pty.BIN.input, flags: 1, leaseGen: 1 })), [pty.BIN.input]), /bin_flags/);
  assert.throws(() => pty.checkBinaryRules(pty.parseBinary(body({ binType: pty.BIN.model_reply, leaseGen: 3 })), [pty.BIN.model_reply]), /lease_gen/);
  pty.checkBinaryRules(pty.parseBinary(body({ binType: pty.BIN.model_feed, flags: pty.BIN_FLAG_REPLAY })), [pty.BIN.model_feed]);
  const reserved = body({ binType: pty.BIN.input, leaseGen: 1 });
  reserved[2] = 1;
  assert.throws(() => pty.parseBinary(reserved), /reserved/);
});

test("control bodies must be strict UTF-8 JSON objects", () => {
  assert.equal(pty.parseControlBody(Buffer.from([0x7b, 0xff, 0x7d])), undefined);
  assert.equal(pty.parseControlBody(Buffer.from("[1]")), undefined);
  assert.deepEqual(pty.parseControlBody(Buffer.from('{"k":"é"}')), { k: "é" });
});

test("the shipped schemas load and validate representative bodies", () => {
  const registry = new pty.SchemaRegistry();
  const spawn = { session_id: KEY, runtime_epoch: 1, cols: 80, rows: 24, argv: ["a"], cwd: "/", env: { TERM: "x" }, lease_gen: 1 };
  assert.equal(registry.validate("requests.schema.json#/$defs/pty.spawn", spawn), null);
  assert.match(registry.validate("requests.schema.json#/$defs/pty.spawn", { ...spawn, env: { TERM: 1 } }), /env\.TERM/);
  assert.match(registry.validate("requests.schema.json#/$defs/pty.spawn", { ...spawn, session_id: "X" }), /session_id/);
  assert.equal(registry.validate("envelope.schema.json#/$defs/Envelope", { v: 1, kind: "evt", type: "x", body: {} }), null);
  assert.notEqual(registry.validate("envelope.schema.json#/$defs/Envelope", { v: 1, kind: "res", id: "1", type: "x", ok: false }), null);
});

test("a schema using an unsupported keyword is refused at load", () => {
  const dir = mkdtempSync(join(tmpdir(), "ksp-schema-"));
  writeFileSync(join(dir, "x.schema.json"), JSON.stringify({ $defs: { a: { type: "string", format: "uuid" } } }));
  assert.throws(() => new pty.SchemaRegistry(dir), /unsupported schema keyword "format"/);
});
