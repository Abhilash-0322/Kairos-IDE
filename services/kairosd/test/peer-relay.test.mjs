// KAI-193 L5 (M21 section 8): the live terminal of a session another Mac runs. This Mac's kairosd
// sends the viewer's terminal rows to the owner over L2's PeerHandle and carries the owner's frames
// and terminal events back; keyboard input goes out with PeerHandle.input. A fake handle stands in
// for L2's link (no real Mac is contacted).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { forwarding } from "../dist/peer-agents/forward.js";
import { PeerTerminalRelay } from "../dist/peer-agents/relay.js";

const MACBOOK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b001";
const SESSION = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c001";
const key = { session_id: SESSION, runtime_epoch: 2 };

function fakeHandle({ withEvent = true } = {}) {
  const binary = new Set();
  const pushes = new Map();
  const handle = {
    hostId: MACBOOK, label: "MacBook", sent: [], inputs: [], events: [],
    async request(type, body) {
      handle.sent.push({ type, body });
      if (type === "session.attach") {
        // The owner answers, then its snapshot frames follow.
        queueMicrotask(() => handle.frame({ kind: "snapshot_chunk", sessionId: SESSION, runtimeEpoch: 2, position: 0, payload: Buffer.from("snap") }));
        return { attached: true };
      }
      if (type === "lease.acquire") return { lease_gen: 7 };
      if (handle.refuse) throw Object.assign(new Error("no"), { code: "E_SESSION_UNKNOWN", message: "no", retryable: false });
      return { ok: true };
    },
    onBinary(cb) { binary.add(cb); return () => binary.delete(cb); },
    onPush(type, cb) { const set = pushes.get(type) ?? new Set(); set.add(cb); pushes.set(type, set); return () => set.delete(cb); },
    input(k, seq, gen, payload) { handle.inputs.push({ k, seq, gen, payload: Buffer.from(payload).toString() }); },
    frame(f) { for (const cb of binary) cb(f); },
    push(type, body) { for (const cb of pushes.get(type) ?? []) cb(body); },
  };
  if (withEvent) handle.event = (type, body) => handle.events.push({ type, body });
  return handle;
}

function setup(handle) {
  const online = new Set([handle]);
  const router = {
    links: { peers: () => [...online] },
    now: () => new Date("2026-12-11T22:00:00Z"),
    async hosts() { return new Map([[MACBOOK, { host_id: MACBOOK, label: "MacBook", online: online.size > 0, last_seen: null }]]); },
    async ownerOf() { return MACBOOK; },
  };
  const relay = new PeerTerminalRelay(router);
  const out = [];
  relay.use({
    binary: (socket, frame) => { out.push({ to: socket.name, kind: frame.kind, text: Buffer.from(frame.payload).toString() }); return !socket.destroyed; },
    event: (socket, type, body) => out.push({ to: socket.name, type, body }),
  });
  router.relay = relay;
  return { relay, router, out, offline: () => online.clear() };
}
const sock = (name) => ({ name, destroyed: false });

test("attach goes to the owner and its snapshot and output frames reach the viewer, not other clients", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const viewer = sock("desk");
  assert.deepEqual(await relay.request("session.attach", viewer, { ...key, after_seq: null }, MACBOOK), { attached: true });
  await new Promise((r) => setImmediate(r));
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 2, position: 5, payload: Buffer.from("hello") });
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 3, position: 1, payload: Buffer.from("other epoch") });
  assert.deepEqual(out, [{ to: "desk", kind: "snapshot_chunk", text: "snap" }, { to: "desk", kind: "output", text: "hello" }]);
  assert.deepEqual(h.sent, [{ type: "session.attach", body: { ...key, after_seq: null } }]);
  assert.equal(relay.viewers(key), 1);
});

test("typing goes out under the owner's lease; its input_ack comes back only to who typed; resize/exit reach every viewer", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const writer = sock("desk");
  const watcher = sock("phone");
  await relay.request("session.attach", writer, { ...key, after_seq: 0 }, MACBOOK);
  await relay.request("session.attach", watcher, { ...key, after_seq: 0 }, MACBOOK);
  assert.deepEqual(await relay.request("lease.acquire", writer, key, MACBOOK), { lease_gen: 7 });
  assert.equal(relay.input(writer, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 7, payload: Buffer.from("ls\r") }), true);
  assert.deepEqual(h.inputs, [{ k: key, seq: 1, gen: 7, payload: "ls\r" }]);
  out.length = 0;
  h.push("terminal.input_ack", { ...key, through_input_seq: 1 });
  h.push("terminal.resized", { ...key, cols: 100, rows: 30, seq: 9 });
  assert.deepEqual(out.map((o) => [o.to, o.type]), [["desk", "terminal.input_ack"], ["desk", "terminal.resized"], ["phone", "terminal.resized"]]);
  assert.equal(relay.input(sock("x"), { sessionId: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c0ff", runtimeEpoch: 1, position: 1, leaseGen: 1, payload: Buffer.from("x") }), false, "an unrelayed session stays local");
});

test("a viewer's terminal.ack goes to the owner when the link can send events; a closed client stops receiving", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const viewer = sock("desk");
  await relay.request("session.attach", viewer, { ...key, after_seq: 0 }, MACBOOK);
  assert.equal(relay.ack(viewer, { ...key, through_seq: 5 }), true);
  assert.deepEqual(h.events, [{ type: "terminal.ack", body: { ...key, through_seq: 5 } }]);
  relay.closed(viewer);
  out.length = 0;
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 2, position: 6, payload: Buffer.from("late") });
  assert.deepEqual(out, []);
  assert.equal(relay.viewers(key), 0);
  // Without L2's event(), the ack is absorbed here and the owner's window resyncs the view instead.
  const plain = fakeHandle({ withEvent: false });
  const other = setup(plain);
  await other.relay.request("session.attach", viewer, { ...key, after_seq: 0 }, MACBOOK);
  assert.equal(other.relay.ack(viewer, { ...key, through_seq: 5 }), true);
});

test("a refused attach leaves no viewer; input after the owner went offline is refused with E_HOST_LOST, never dropped", async () => {
  const h = fakeHandle();
  h.refuse = true;
  const { relay, out, offline } = setup(h);
  const viewer = sock("desk");
  await assert.rejects(relay.request("terminal.snapshot", viewer, { ...key, max_bytes: 1000 }, MACBOOK), (e) => e.error?.code === "E_SESSION_UNKNOWN" || e.code === "E_SESSION_UNKNOWN");
  assert.equal(relay.viewers(key), 0);
  h.refuse = false;
  await relay.request("lease.acquire", viewer, key, MACBOOK);
  offline();
  assert.equal(relay.input(viewer, { sessionId: SESSION, runtimeEpoch: 2, position: 3, leaseGen: 7, payload: Buffer.from("x") }), true);
  // The ack names the last position accepted from this client (none yet), as the owner's own refusals do.
  assert.deepEqual(out.at(-1), { to: "desk", type: "terminal.input_ack", body: { ...key, through_input_seq: 0, error: "E_HOST_LOST" } });
});

test("forwarding sends a mirrored session's attach through the relay once the daemon wired it", async () => {
  const h = fakeHandle();
  const { router } = setup(h);
  const handlers = new HandlerRegistry();
  const local = [];
  handlers.register("session.attach", (_r, body) => { local.push(body); return { local: true }; });
  handlers.wrap("session.attach", forwarding("session.attach", router));
  const ctx = { connectionId: 1, socket: sock("desk"), role: "desktop", capabilities: new Set(), binding: null, readonly: false, remote: null };
  assert.deepEqual(await handlers.get("session.attach").handler(ctx, { ...key, after_seq: null }), { attached: true });
  assert.equal(local.length, 0, "the local handler never ran");
});

// R2 repro for L5 a3a03fb5 (not run by R2; append to services/kairosd/test/peer-relay.test.mjs).
// Two local writers on this Mac share ONE owner connection (the peer link). The owner dedupes input
// by (socket, session) position (daemon.ts:847-850, clientSeqs keyed by socket at 827-835), so
// positions from different local clients must not reach it unchanged, and an ack must reach only
// the client whose positions it covers.
test("R2: a second local writer's keystrokes are not sent with colliding positions, and acks go only to who typed", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const phone = sock("phone");
  const desk = sock("desk");
  await relay.request("session.attach", phone, { ...key, after_seq: 0 }, MACBOOK);
  await relay.request("session.attach", desk, { ...key, after_seq: 0 }, MACBOOK);
  await relay.request("lease.acquire", phone, key, MACBOOK);
  for (let p = 1; p <= 5; p += 1) relay.input(phone, { sessionId: SESSION, runtimeEpoch: 2, position: p, leaseGen: 7, payload: Buffer.from("a") });
  // L5 (applying R2's repro): the owner acks the phone's keystrokes before the desk types, as it does
  // live. An ack that covered both clients' input would rightly reach both (asserted below).
  out.length = 0;
  h.push("terminal.input_ack", { ...key, through_input_seq: 5 });
  assert.deepEqual(out.filter((o) => o.type === "terminal.input_ack").map((o) => [o.to, o.body.through_input_seq]), [["phone", 5]]);
  await relay.request("lease.acquire", desk, key, MACBOOK);
  relay.input(desk, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 7, payload: Buffer.from("b") });
  // The owner would discard seq 1 as a duplicate of the phone's 1..5: the relay must renumber.
  const seqs = h.inputs.map((i) => i.seq);
  assert.equal(new Set(seqs).size, seqs.length, `positions sent to the owner must be unique per peer link: ${seqs}`);
  assert.ok(seqs.at(-1) > 5, "the desk's first keystroke must go after the phone's");
  out.length = 0;
  h.push("terminal.input_ack", { ...key, through_input_seq: seqs.at(-1) });
  assert.deepEqual(out.filter((o) => o.type === "terminal.input_ack").map((o) => o.to), ["desk"], "the ack for the desk's keystroke goes to the desk only");
});

test("R2: a local client that never acquired the lease cannot type under another client's lease", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const desk = sock("desk");
  const other = sock("other");
  await relay.request("session.attach", desk, { ...key, after_seq: 0 }, MACBOOK);
  await relay.request("session.attach", other, { ...key, after_seq: 0 }, MACBOOK);
  await relay.request("lease.acquire", desk, key, MACBOOK); // lease_gen 7, held by the peer link at the owner
  out.length = 0;
  relay.input(other, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 7, payload: Buffer.from("rm -rf x\r") });
  assert.equal(h.inputs.length, 0, "input from a socket without the lease must not reach the owner");
  assert.ok(out.some((o) => o.to === "other" && o.type === "terminal.input_ack" && o.body?.error), "it is refused locally (E_LEASE_FENCED or similar)");
});

test("L5: one owner ack that covers two local clients' keystrokes reaches each, in its own numbering", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const phone = sock("phone");
  const desk = sock("desk");
  await relay.request("lease.acquire", phone, key, MACBOOK);
  relay.input(phone, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 7, payload: Buffer.from("a") });
  relay.input(phone, { sessionId: SESSION, runtimeEpoch: 2, position: 2, leaseGen: 7, payload: Buffer.from("b") });
  await relay.request("lease.acquire", desk, key, MACBOOK);
  relay.input(phone, { sessionId: SESSION, runtimeEpoch: 2, position: 3, leaseGen: 7, payload: Buffer.from("late") });
  relay.input(desk, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 7, payload: Buffer.from("c") });
  assert.deepEqual(h.inputs.map((i) => [i.seq, i.payload]), [[1, "a"], [2, "b"], [3, "c"]], "the phone lost the lease locally, so its late keystroke never left");
  assert.deepEqual(out.filter((o) => o.type === "terminal.input_ack").map((o) => [o.to, o.body.through_input_seq, o.body.error]), [["phone", 2, "E_LEASE_FENCED"]]);
  out.length = 0;
  h.push("terminal.input_ack", { ...key, through_input_seq: 3 });
  assert.deepEqual(out.map((o) => [o.to, o.body.through_input_seq]), [["phone", 2], ["desk", 1]]);
  relay.input(desk, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 7, payload: Buffer.from("dup") });
  assert.equal(h.inputs.length, 3, "a duplicate position is acked locally and never resent");
});

test("L5: a refused lease.acquire makes no holder; a dropped link resyncs every viewer and refuses pending input", async () => {
  const h = fakeHandle();
  let closeLink;
  h.closed = new Promise((resolve) => { closeLink = resolve; });
  const { relay, out } = setup(h);
  const desk = sock("desk");
  const phone = sock("phone");
  h.request = async (type, body) => {
    h.sent.push({ type, body });
    if (type === "lease.acquire" && body.refuse) throw Object.assign(new Error("held"), { code: "E_LEASE_HELD", message: "held", retryable: true });
    return type === "lease.acquire" ? { lease_gen: 9 } : { attached: true };
  };
  await relay.request("session.attach", desk, { ...key, after_seq: 0 }, MACBOOK);
  await relay.request("session.attach", phone, { ...key, after_seq: 0 }, MACBOOK);
  await assert.rejects(relay.request("lease.acquire", phone, { ...key, refuse: true }, MACBOOK));
  relay.input(phone, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 9, payload: Buffer.from("x") });
  assert.equal(h.inputs.length, 0, "no holder after a refused acquire");
  await relay.request("lease.acquire", desk, key, MACBOOK);
  relay.input(desk, { sessionId: SESSION, runtimeEpoch: 2, position: 1, leaseGen: 9, payload: Buffer.from("y") });
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 2, position: 12, payload: Buffer.from("o") });
  out.length = 0;
  closeLink();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(out.map((o) => [o.to, o.type, o.body.error ?? o.body.head_seq]), [
    ["desk", "terminal.input_ack", "E_HOST_LOST"], ["desk", "terminal.resync", 12], ["phone", "terminal.resync", 12],
  ]);
  assert.equal(relay.viewers(key), 0, "the entries go; each client attaches again");
});

test("L5 (R2 m3): a second local viewer's snapshot goes only to it, and the first viewer never sees output twice", async () => {
  const h = fakeHandle();
  const { relay, out } = setup(h);
  const desk = sock("desk");
  const phone = sock("phone");
  await relay.request("session.attach", desk, { ...key, after_seq: null }, MACBOOK);
  await new Promise((r) => setImmediate(r));
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 2, position: 5, payload: Buffer.from("five") });
  out.length = 0;
  await relay.request("session.attach", phone, { ...key, after_seq: null }, MACBOOK);
  await new Promise((r) => setImmediate(r));
  // The shared link re-attached: the owner replays from its cut, then goes on.
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 2, position: 5, payload: Buffer.from("five") });
  h.frame({ kind: "output", sessionId: SESSION, runtimeEpoch: 2, position: 6, payload: Buffer.from("six") });
  assert.deepEqual(out.map((o) => [o.to, o.kind, o.text]), [
    ["phone", "snapshot_chunk", "snap"], ["phone", "output", "five"], ["desk", "output", "six"], ["phone", "output", "six"],
  ]);
});
