import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { FRAME_HEADER } from "@kairos/ksp/pty";
import { BIN, parseBinary } from "../dist/host-link.js";
import { SnapshotBridge, SnapshotFailure } from "../dist/snapshots.js";

const KEY = { session_id: "0193a3c4-0000-7000-8000-00000000c0de", runtime_epoch: 1 };
const OTHER = { ...KEY, runtime_epoch: 2 };
const digest = (data) => createHash("sha256").update(data).digest("hex");
const meta = (payload, changes = {}) => ({
  ...KEY, snapshot_id: "snapshot-test", format: 1, seq: 7, cols: 80, rows: 24,
  bytes: payload.length, chunks: payload.length === 0 ? 0 : 1, sha256: digest(payload), fidelity: "declared", approximations: [],
  scrollback_rows: 0, scrollback_dropped_rows: 0, active_buffer: "normal", sync_active: false,
  carry_bytes: 0, engine: { name: "test", version: "1", adapter_version: "1" }, captured_at: "2026-11-21T00:00:00Z", ...changes,
});
const chunk = (payload, position = 0, key = KEY) => ({
  bin_type: BIN.snapshotChunk, bin_flags: 0, ...key, position, lease_gen: 0, payload,
});
const tick = () => Promise.resolve();

function rig() {
  const requests = [];
  let resolveClosed;
  let closed = false;
  const host = {
    welcome: {}, isClosed: () => closed, closed: new Promise((resolve) => { resolveClosed = resolve; }),
    request: (type, body, timeout) => new Promise((resolve) => requests.push({ type, body, timeout, resolve })),
    closeCount: 0,
    sendBinary() {}, close() { this.closeCount += 1; closed = true; resolveClosed(); },
  };
  let current = host;
  const timers = new Set();
  const bridge = new SnapshotBridge({ currentHost: () => current, schedule(callback, delay) {
    assert.equal(delay, 15_000);
    timers.add(callback);
    return () => timers.delete(callback);
  } });
  return { bridge, host, requests, timers, replace: (next) => { current = next; } };
}

test("captures response-coalesced early chunks and publishes only a complete verified snapshot", async () => {
  const r = rig();
  const payload = Buffer.from("\u001b[2J\u001b[Hsaved terminal");
  const result = r.bridge.capture(KEY, 1024, {});
  let published = false;
  void result.then(() => { published = true; });
  assert.deepEqual(r.requests[0].body, { ...KEY, max_bytes: 1024, wait_ms: 100 });
  assert.equal(r.requests[0].timeout, 15_000);
  const split = 6;
  // Response resolution precedes its Promise continuation, as in host-link.
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(payload, { chunks: 2 }) } });
  r.bridge.accept(chunk(payload.subarray(0, split)), r.host);
  assert.equal(published, false);
  r.bridge.accept(chunk(payload.subarray(split), 1), r.host);
  const got = await result;
  assert.equal(got.snapshot.seq, 7);
  const bodies = got.frames.map((frame) => parseBinary(frame.subarray(FRAME_HEADER)));
  assert.deepEqual(bodies.map((body) => body.position), [0, 1]);
  assert.deepEqual(Buffer.concat(bodies.map((body) => body.payload)), payload);
  assert.equal(r.timers.size, 0);
});

test("holds metadata until the final chunk arrives and copies decoder input", async () => {
  const r = rig();
  const payload = Buffer.from("stored");
  const result = r.bridge.capture(KEY);
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(payload) } });
  await tick();
  let settled = false;
  void result.then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  r.bridge.accept(chunk(payload), r.host);
  payload.fill(0);
  const got = await result;
  assert.equal(parseBinary(got.frames[0].subarray(FRAME_HEADER)).payload.toString(), "stored");
});

test("separates session generations and refuses overlapping same-key calls", async () => {
  const r = rig();
  const a = r.bridge.capture(KEY);
  const b = r.bridge.capture(OTHER);
  await assert.rejects(r.bridge.capture(KEY), (error) => error instanceof SnapshotFailure && error.error.code === "E_TOO_MANY_REQUESTS");
  const one = Buffer.from("first");
  const two = Buffer.from("second");
  r.bridge.accept(chunk(two, 0, OTHER), r.host);
  r.bridge.accept(chunk(one), r.host);
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(one) } });
  r.requests[1].resolve({ ok: true, body: { snapshot: meta(two, OTHER) } });
  assert.equal((await a).snapshot.runtime_epoch, 1);
  assert.equal((await b).snapshot.runtime_epoch, 2);
});

test("rejects incorrect checksum without releasing a partial frame and fences late chunks", async () => {
  const r = rig();
  const result = r.bridge.capture(KEY);
  const rejected = assert.rejects(result, (error) => {
    assert.deepEqual(error.error, {
      code: "E_SNAPSHOT_UNFAITHFUL", message: "snapshot checksum mismatch", retryable: false, details: { reason: "engine_error" },
    });
    return true;
  });
  r.bridge.accept(chunk(Buffer.from("evil")), r.host);
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(Buffer.from("good")) } });
  await rejected;
  assert.equal(r.host.closeCount, 1);
  r.bridge.accept(chunk(Buffer.from("late"), 1), r.host);
  await assert.rejects(r.bridge.capture(KEY), (error) => error.error.code === "E_HOST_LOST");
  assert.equal(r.requests.length, 1);
  assert.equal(r.timers.size, 0);
});

test("rejects unordered, over-limit and empty chunks before accepting metadata", async () => {
  for (const bad of [chunk(Buffer.from("x"), 1), chunk(Buffer.alloc(3)), chunk(Buffer.alloc(0))]) {
    const r = rig();
    const result = r.bridge.capture(KEY, 2);
    const rejected = assert.rejects(result, (error) => error.error.code === "E_SNAPSHOT_UNFAITHFUL");
    r.bridge.accept(bad, r.host);
    await rejected;
    assert.equal(r.timers.size, 0);
  }
});

test("validates full metadata identity and declared byte/chunk inventory", async () => {
  const bytes = Buffer.from("x");
  for (const change of [{ runtime_epoch: 3 }, { chunks: 257 }, { bytes: 2, chunks: 1 }, { sha256: "unknown" }, { engine: null }, { approximations: [9] }]) {
    const r = rig();
    const result = r.bridge.capture(KEY);
    const rejected = assert.rejects(result, (error) => error.error.code === "E_SNAPSHOT_UNFAITHFUL");
    r.bridge.accept(chunk(bytes), r.host);
    r.requests[0].resolve({ ok: true, body: { snapshot: meta(bytes, change) } });
    await rejected;
  }
});

test("preserves explicit model refusal and allows a later clean refusal retry", async () => {
  const r = rig();
  const refusal = { code: "E_MODEL_UNAVAILABLE", message: "restarting", retryable: true };
  const result = r.bridge.capture(KEY);
  const rejected = assert.rejects(result, (error) => error.error === refusal);
  r.requests[0].resolve({ ok: false, error: refusal });
  await rejected;
  assert.equal(r.host.closeCount, 0);
  const next = r.bridge.capture(KEY);
  const nextRejected = assert.rejects(next);
  r.bridge.abortHost(r.host);
  await nextRejected;
  assert.equal(r.requests.length, 2);
});

test("owner cancellation closes only the ambiguous host transport and fails all of its captures", async () => {
  const r = rig();
  const owner = {};
  const a = r.bridge.capture(KEY, 1024, owner);
  const b = r.bridge.capture(OTHER, 1024, {});
  const rejected = assert.rejects(a, (error) => error.error.code === "E_HOST_LOST");
  const otherRejected = assert.rejects(b, (error) => error.error.code === "E_HOST_LOST");
  r.bridge.abortOwner(owner);
  await rejected;
  await otherRejected;
  assert.equal(r.host.closeCount, 1);
  assert.equal(r.timers.size, 0);
  await assert.rejects(r.bridge.capture(KEY));
});

test("timeout is a whole-flight bound even after metadata and cannot admit old chunks into a retry", async () => {
  const r = rig();
  const result = r.bridge.capture(KEY);
  const rejected = assert.rejects(result, (error) => error.error.code === "E_HOST_LOST");
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(Buffer.from("late")) } });
  await tick();
  assert.equal(r.timers.size, 1);
  [...r.timers][0]();
  await rejected;
  assert.equal(r.timers.size, 0);
  await assert.rejects(r.bridge.capture(KEY));
  r.bridge.accept(chunk(Buffer.from("late")), r.host);
  assert.equal(r.requests.length, 1);
});

test("host identity fences stale callbacks and host close rejects pending captures", async () => {
  const r = rig();
  const otherHost = rig().host;
  const result = r.bridge.capture(KEY);
  const bytes = Buffer.from("current");
  r.bridge.accept(chunk(Buffer.from("wrong")), otherHost);
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(bytes) } });
  r.bridge.accept(chunk(bytes), r.host);
  assert.equal((await result).snapshot.bytes, bytes.length);
  const next = r.bridge.capture(KEY);
  const rejected = assert.rejects(next, (error) => error.error.code === "E_HOST_LOST");
  r.host.close();
  await rejected;
  assert.equal(r.timers.size, 0);
});

test("accepts an empty faithful snapshot and refuses invalid client bounds before dispatch", async () => {
  const r = rig();
  for (const max of [0, 8_388_609, NaN, 1.5]) await assert.rejects(r.bridge.capture(KEY, max));
  assert.equal(r.requests.length, 0);
  const result = r.bridge.capture(KEY);
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(Buffer.alloc(0)) } });
  assert.deepEqual((await result).frames, []);
  assert.equal(r.timers.size, 0);
});

test("preserves explicitly declared restore approximations and gap fidelity", async () => {
  const r = rig();
  const bytes = Buffer.from("restored declared state");
  const metadata = meta(bytes, { fidelity: "gap", approximations: ["palette_set", "scrollback_dropped"] });
  const result = r.bridge.capture(KEY);
  r.bridge.accept(chunk(bytes), r.host);
  r.requests[0].resolve({ ok: true, body: { snapshot: metadata } });
  assert.deepEqual((await result).snapshot, metadata);
});

test("calls the metadata barrier before the final chunk and before publishing a capture", async () => {
  const r = rig();
  const bytes = Buffer.from("snapshot bytes");
  const events = [];
  const result = r.bridge.capture(KEY, 1024, {}, (metadata) => events.push(`subscribe:${metadata.seq + 1}`));
  void result.then(() => events.push("published"));
  r.requests[0].resolve({ ok: true, body: { snapshot: meta(bytes) } });
  await tick();
  assert.deepEqual(events, ["subscribe:8"]);
  r.bridge.accept(chunk(bytes), r.host);
  await result;
  assert.deepEqual(events, ["subscribe:8", "published"]);
});

test("reconnected transport admits a new capture while stale same-key callbacks are ignored", async () => {
  const r = rig();
  const owner = {};
  const old = r.bridge.capture(KEY, 1024, owner);
  const rejected = assert.rejects(old);
  r.bridge.abortOwner(owner);
  await rejected;
  const fresh = rig();
  r.replace(fresh.host);
  const bytes = Buffer.from("new generation host transport");
  const next = r.bridge.capture(KEY);
  r.bridge.accept(chunk(Buffer.from("stale")), r.host);
  fresh.requests[0].resolve({ ok: true, body: { snapshot: meta(bytes) } });
  r.bridge.accept(chunk(bytes), fresh.host);
  assert.equal((await next).snapshot.sha256, digest(bytes));
  assert.equal(fresh.host.closeCount, 0);
});
