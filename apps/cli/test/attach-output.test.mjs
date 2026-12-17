// Snapshot receiver component evidence only. Installed real-model acceptance
// remains in the separately invoked continuity helper, never substituted here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { EXIT, run } from "@kairos/cli";
import { AttachOutput, MAX_ATTACH_BUFFER_BYTES } from "../dist/attach-output.js";
import { cli, startFake } from "./fake-kairosd.mjs";
const KEY = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", runtime_epoch: 1 };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function meta(bytes, extra = {}, key = KEY) {
  return { ...key, snapshot_id: "receiver-fixture", format: 1, seq: 2, cols: 80, rows: 24,
    bytes: bytes.length, chunks: 2, sha256: hash(bytes), fidelity: "declared", approximations: [], scrollback_rows: 0,
    scrollback_dropped_rows: 0, active_buffer: "normal", sync_active: false, carry_bytes: 0,
    engine: { name: "@xterm/headless", version: "6.0.0", adapter_version: "0.1.0" }, captured_at: "2026-11-21T00:00:00.000Z", ...extra };
}
const response = (snapshot, state = "running") => ({ mode: snapshot ? "snapshot" : "tail", snapshot,
  first_seq: snapshot ? snapshot.seq + 1 : 1, dims: { cols: snapshot?.cols ?? 80, rows: snapshot?.rows ?? 24 }, lease_gen: null, state });
const frame = (binType, position, text, key = KEY) => ({ binType, flags: 0, ...{ sessionId: key.session_id, runtimeEpoch: key.runtime_epoch }, position, leaseGen: 0, payload: Buffer.from(text) });
function fixture({ held = false } = {}) {
  const writes = [], callbacks = [], acks = [], errors = [], notices = [], installs = []; let repairs = 0;
  const receiver = new AttachOutput(KEY, { prepare: async (snapshot) => { installs.push({ ...snapshot }); }, write: (bytes, done) => { writes.push(bytes.toString()); if (held) callbacks.push(done); else done(); },
    acknowledge: (seq) => acks.push(seq), failed: (error) => errors.push(error.message), notice: (text) => notices.push(text), reattach: () => { repairs += 1; } });
  return { receiver, writes, callbacks, acks, errors, notices, installs, repairs: () => repairs };
}

test("snapshot validates whole payload before writing, installs in chunk order, then tail begins at cut+1 and ACK waits for stdout", { timeout: 60_000 }, async () => {
  const f = fixture({ held: true }); const bytes = Buffer.from("SNAPSHOT"); const ready = f.receiver.response(response(meta(bytes)));
  f.receiver.frame(frame(ksp.BIN.output, 3, "TAIL"));
  f.receiver.frame(frame(ksp.BIN.output, 2, "covered"));
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "SHOT")); assert.deepEqual(f.writes, []);
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP")); await tick(); assert.deepEqual(f.writes, ["SNAP"]); assert.deepEqual(f.acks, []);
  f.callbacks.shift()(); await tick(); assert.deepEqual(f.writes, ["SNAP", "SHOT"]); assert.deepEqual(f.acks, []);
  f.callbacks.shift()(); assert.equal(await ready, true); await tick(); assert.deepEqual(f.writes, ["SNAP", "SHOT", "TAIL"]); assert.deepEqual(f.acks, [2]);
  f.callbacks.shift()(); await f.receiver.drain(); assert.deepEqual(f.acks, [2, 3]); assert.deepEqual(f.errors, []); f.receiver.close();
});

test("chunks may coalesce before attach response and corrupt SHA installs zero bytes", { timeout: 60_000 }, async () => {
  const f = fixture(); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "BAD")); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "HASH"));
  assert.deepEqual(f.writes, []);
  assert.equal(await f.receiver.response(response(meta(Buffer.from("GOOD VT")))), false);
  assert.deepEqual(f.writes, []); assert.deepEqual(f.installs, []); assert.match(f.errors[0], /SHA-256/); assert.equal(await f.receiver.drain(), false);
});

test("key, format, dimension and declared-length failures refuse before stdout install", { timeout: 60_000 }, async () => {
  for (const change of [{ session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708197" }, { runtime_epoch: 2 }, { format: 2 }, { bytes: 9 }, { sha256: "not-a-hash" }]) {
    const f = fixture(); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP")); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "SHOT"));
    assert.equal(await f.receiver.response(response(meta(Buffer.from("SNAPSHOT"), change))), false); assert.deepEqual(f.writes, []); assert.equal(f.errors.length, 1);
  }
  const f = fixture(); const body = response(meta(Buffer.from("SNAPSHOT"))); body.dims.cols = 81;
  assert.equal(await f.receiver.response(body), false); assert.deepEqual(f.writes, []);
});

test("the existing 8 MiB cap includes early snapshot chunks and queued tail; overflow cannot render partial unverified VT", { timeout: 60_000 }, () => {
  const f = fixture(); const part = Buffer.alloc(ksp.KSP_LIMITS.max_snapshot_chunk);
  for (let index = 0; index <= MAX_ATTACH_BUFFER_BYTES / part.length; index++) f.receiver.frame(frame(ksp.BIN.snapshot_chunk, index, part));
  assert.equal(f.receiver.closed, true); assert.match(f.errors[0], /8 MiB/); assert.deepEqual(f.writes, []);
});

test("tail is ordered, duplicates are suppressed, and a resize consumes its shared stream sequence", { timeout: 60_000 }, async () => {
  const f = fixture(); await f.receiver.response(response(null));
  f.receiver.frame(frame(ksp.BIN.output, 3, "B")); f.receiver.resized(2); f.receiver.frame(frame(ksp.BIN.output, 1, "A")); f.receiver.frame(frame(ksp.BIN.output, 1, "A"));
  await f.receiver.drain(); f.receiver.frame(frame(ksp.BIN.output, 3, "B")); await tick();
  assert.equal(f.writes.join(""), "AB"); assert.deepEqual(f.acks, [1, 2, 3]); assert.deepEqual(f.errors, []); f.receiver.close();
});

test("resync snapshot replaces its covered tail, then continues exactly once from new cut+1", { timeout: 60_000 }, async () => {
  const f = fixture(); await f.receiver.response(response(null)); f.receiver.frame(frame(ksp.BIN.output, 1, "A")); await f.receiver.drain();
  f.receiver.begin(); f.receiver.frame(frame(ksp.BIN.output, 3, "C")); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "STATE"));
  assert.equal(await f.receiver.response(response(meta(Buffer.from("STATE"), { chunks: 1 }))), true);
  await f.receiver.drain(); f.receiver.frame(frame(ksp.BIN.output, 2, "old")); f.receiver.frame(frame(ksp.BIN.output, 3, "C"));
  assert.equal(f.writes.join(""), "ASTATEC"); assert.deepEqual(f.acks, [1, 2, 3]); assert.deepEqual(f.errors, []); f.receiver.close();
});

test("a stream gap never prints future output and requests one repair for the current cut", { timeout: 60_000 }, async () => {
  const f = fixture(); await f.receiver.response(response(null)); f.receiver.frame(frame(ksp.BIN.output, 2, "unsafe-future")); await tick();
  assert.deepEqual(f.writes, []); assert.equal(f.repairs(), 1);
  f.receiver.begin(); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "RECOVERED"));
  await f.receiver.response(response(meta(Buffer.from("RECOVERED"), { chunks: 1 }))); await f.receiver.drain();
  assert.equal(f.writes.join(""), "RECOVERED"); assert.deepEqual(f.acks, [2]); f.receiver.close();
});

test("declared approximations and dropped scrollback are surfaced honestly without rejecting valid VT", { timeout: 60_000 }, async () => {
  const f = fixture(); const ready = f.receiver.response(response(meta(Buffer.from("VALID"), { chunks: 1, approximations: ["saved_cursor_pending_wrap"], scrollback_dropped_rows: 4 })));
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "VALID")); assert.equal(await ready, true); await f.receiver.drain();
  assert.equal(f.writes.join(""), "VALID"); assert.match(f.notices[0], /saved_cursor_pending_wrap/); assert.match(f.notices[0], /dropped scrollback rows: 4/); assert.deepEqual(f.errors, []); f.receiver.close();
});

test("close while metadata/chunks are incomplete settles pending waiters and writes or ACKs nothing", { timeout: 60_000 }, async () => {
  const f = fixture(); const ready = f.receiver.response(response(meta(Buffer.from("SNAPSHOT")))); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP"));
  const drain = f.receiver.drain(); f.receiver.close(); assert.equal(await ready, false); assert.equal(await drain, false);
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "SHOT")); assert.deepEqual(f.writes, []); assert.deepEqual(f.acks, []);
});

test("exit waits until complete validated snapshot installation and stdout callbacks", { timeout: 60_000 }, async () => {
  const f = fixture({ held: true }); let ended = false;
  const ready = f.receiver.response(response(meta(Buffer.from("SNAPSHOT")), "exited")); f.receiver.end(3, () => { ended = true; f.receiver.close(); });
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP")); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "SHOT")); await tick(); assert.equal(ended, false);
  f.callbacks.shift()(); await tick(); assert.equal(ended, false); f.callbacks.shift()(); await ready; await tick(); assert.equal(ended, true); assert.equal(f.writes.join(""), "SNAPSHOT");
});

async function protocolFixture(t, state = "exited") {
  const fake = await startFake(t); const key = fake.seed({ state }); const output = []; let leaseCalls = 0, resolveBody, entered;
  const handlerEntered = new Promise((resolve) => { entered = resolve; });
  fake.server.options.handlers.get("lease.acquire").handler = () => { leaseCalls += 1; throw new Error("lease must not run before ended snapshot installation"); };
  fake.server.options.handlers.get("session.attach").handler = (request) => { entered(request); return new Promise((resolve) => { resolveBody = resolve; }); };
  const stdout = new Writable({ write(bytes, _encoding, done) { output.push(Buffer.from(bytes)); done(); } });
  const running = cli(run, ["session", "attach", key.session_id, "--epoch", "1", "--support", fake.support], { stdin: new PassThrough(), stdout });
  const request = await handlerEntered;
  const send = (index, text) => fake.server.of(request.socket).sendBinary(ksp.encodeBinary(frame(ksp.BIN.snapshot_chunk, index, text, key)));
  return { fake, key, running, send, output, body: (body) => resolveBody(body), leaseCalls: () => leaseCalls, socket: request.socket };
}

test("actual attach call handles chunks before its continuation and gates ended-state finish/lease until complete install", { timeout: 60_000 }, async (t) => {
  const f = await protocolFixture(t); f.send(0, "SNAP"); f.body(response(meta(Buffer.from("SNAPSHOT"), {}, f.key), "exited")); await tick();
  assert.equal(Buffer.concat(f.output).length, 0); assert.equal(f.leaseCalls(), 0); f.send(1, "SHOT");
  const result = await f.running; assert.equal(result.code, EXIT.ok, result.err); assert.equal(Buffer.concat(f.output).toString(), "\x1bc\x1b[8;24;80tSNAPSHOT"); assert.equal(f.leaseCalls(), 0);
});

test("connection close during incomplete initial snapshot exits unavailable and never prints a partial snapshot", { timeout: 60_000 }, async (t) => {
  const f = await protocolFixture(t); f.body(response(meta(Buffer.from("SNAPSHOT"), {}, f.key))); f.send(0, "SNAP"); await tick(); f.socket.destroy();
  const result = await f.running; assert.equal(result.code, EXIT.unavailable); assert.equal(Buffer.concat(f.output).length, 0); assert.equal(f.leaseCalls(), 0);
});

test("stdout rejection closes the snapshot stream without ACK or writing later chunks", { timeout: 60_000 }, async () => {
  const f = fixture({ held: true }); const ready = f.receiver.response(response(meta(Buffer.from("SNAPSHOT"))));
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP")); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "SHOT"));
  await tick(); f.callbacks.shift()(new Error("stdout closed")); assert.equal(await ready, false); await tick();
  assert.deepEqual(f.writes, ["SNAP"]); assert.deepEqual(f.acks, []); assert.equal(f.errors.length, 1); assert.equal(f.receiver.closed, true);
});

test("closing during a validated snapshot write cannot install its remaining chunks or ACK afterward", { timeout: 60_000 }, async () => {
  const f = fixture({ held: true }); const ready = f.receiver.response(response(meta(Buffer.from("SNAPSHOT"))));
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP")); f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 1, "SHOT"));
  await tick(); f.receiver.close(); assert.equal(await ready, false); f.callbacks.shift()(); await tick();
  assert.deepEqual(f.writes, ["SNAP"]); assert.deepEqual(f.acks, []); assert.deepEqual(f.errors, []);
});

test("the 2 MiB client_window includes queued and active tail bytes during snapshot installation", { timeout: 60_000 }, async () => {
  const part = Buffer.alloc(ksp.KSP_LIMITS.max_output_payload, 0x61);
  const f = fixture(); const ready = f.receiver.response(response(meta(Buffer.from("SNAPSHOT"))));
  f.receiver.frame(frame(ksp.BIN.snapshot_chunk, 0, "SNAP"));
  for (let n = 0; n <= ksp.KSP_LIMITS.client_window / part.length; n++) f.receiver.frame(frame(ksp.BIN.output, 3 + n, part));
  assert.equal(await ready, false); assert.match(f.errors[0], /client_window/); assert.deepEqual(f.writes, []); assert.deepEqual(f.installs, []);
  const active = fixture({ held: true }); await active.receiver.response(response(null));
  for (let n = 0; n <= ksp.KSP_LIMITS.client_window / part.length; n++) active.receiver.frame(frame(ksp.BIN.output, 1 + n, part));
  assert.equal(active.receiver.closed, true); assert.match(active.errors[0], /client_window/); assert.equal(active.writes.length, 1);
  active.callbacks.shift()(); await tick(); assert.deepEqual(active.acks, []);
});
