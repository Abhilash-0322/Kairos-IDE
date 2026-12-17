// M4-C14 soak (outline 2.1 gate: subscribers resume from durable cursors).
// A writer commits mutations while a real KSP subscriber reads. The subscriber disconnects and
// the daemon's storage, hub and socket restart at seeded random points; each time the subscriber
// resumes from its last applied cursor. Separately: resumes from unavailable cursors, and
// subscribers held past event_queue_max. Real storage and Unix socket, no provider or PTY.
//
// Default volume is a quick slice for ci:fast. KAIROS_M4_C14_FULL=1 runs the M4 table volume
// (10,000 mutations, 20 disconnects, 5 restarts, 20 expired cursors, 20 held subscribers);
// run that only through `pnpm run heavy`.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { decodeEventCursor, encodeEventCursor } from "../dist/ksp/events.js";
import { eventEndpoint } from "./event-subscription-phase1-fixtures.mjs";

const FULL = process.env.KAIROS_M4_C14_FULL === "1";
const VOLUME = FULL
  ? { mutations: 10_000, disconnects: 20, restarts: 5, expired: 20, held: 20 }
  : { mutations: 600, disconnects: 4, restarts: 2, expired: 4, held: 3 };
const SCOPE = "private-event-fixture"; // the fixture's cursorScope
const SEED = Number(process.env.KAIROS_M4_C14_SEED ?? 0xc14);
const HELD_QUEUE_MAX = 16;

// Seeded so a failing run can be replayed exactly.
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
}

async function until(predicate, what, ms = 30_000) {
  const end = Date.now() + ms;
  while (!predicate()) { if (Date.now() >= end) assert.fail(`soak condition did not settle: ${what}`); await delay(2); }
}

/** One logical subscriber that survives disconnects and restarts by resuming from its last applied cursor. */
class Subscriber {
  received = []; pumping = false; overruns = 0; resumes = 0; client = null; id = null; seen = 0; cursor = null;
  constructor(f) { this.f = f; }
  async open() {
    this.client = await this.f.connect([], "cli"); this.seen = 0;
    await this.subscribe(this.cursor);
  }
  async subscribe(after) {
    const reply = await this.client.request("event.subscribe", { after, types: null });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    this.id = reply.body.subscription_id;
    if (this.cursor === null) this.cursor = reply.body.cursor;
    if (after !== null) this.resumes += 1;
  }
  /** Applies pushed events in arrival order; an overrun resubscribes at its resume_after. */
  async pump() {
    if (this.pumping) return; this.pumping = true;
    try { await this.#apply(); } finally { this.pumping = false; }
  }
  async #apply() {
    while (this.client !== null && this.seen < this.client.events.length) {
      const event = this.client.events[this.seen++];
      if (event.type === "event" && event.body.subscription_id === this.id) {
        const seq = decodeEventCursor(event.body.cursor, SCOPE);
        assert.notEqual(seq, null, "pushed cursor must decode in this install scope");
        this.received.push(seq); this.cursor = event.body.cursor;
      } else if (event.type === "event.overrun" && event.body.subscription_id === this.id) {
        this.overruns += 1; this.cursor = event.body.resume_after;
        await this.subscribe(event.body.resume_after);
      }
    }
  }
  async drop() { await this.pump(); const client = this.client; this.client = null; client.close(); await client.closed; }
  get last() { return this.received.length === 0 ? null : this.received[this.received.length - 1]; }
}

/** Counts skips, reorders and duplicates of `received` against the committed sequence. */
function audit(received, committed) {
  let reordered = 0, duplicates = 0, max = 0; const unique = [];
  const seen = new Set();
  for (const seq of received) {
    if (seen.has(seq)) { duplicates += 1; continue; }
    if (seq < max) reordered += 1;
    seen.add(seq); unique.push(seq); max = Math.max(max, seq);
  }
  const skipped = committed.filter((seq) => !seen.has(seq)).length;
  const foreign = unique.filter((seq) => !committed.includes(seq)).length;
  return { received: received.length, committed: committed.length, skipped, reordered, duplicates, foreign };
}

test(`M4-C14: ${VOLUME.mutations} mutations, ${VOLUME.disconnects} disconnects and ${VOLUME.restarts} restarts; the subscriber resumes with 0 skipped and 0 reordered`, { timeout: FULL ? 50 * 60_000 : 60_000 }, async (t) => {
  const f = await eventEndpoint(t); const random = prng(SEED);
  const sub = new Subscriber(f); await sub.open();
  // Interruption points are mutation indices, drawn once up front, so the schedule is fixed by SEED.
  const at = new Map();
  const pick = (kind) => { let i; do { i = 1 + Math.floor(random() * (VOLUME.mutations - 1)); } while (at.has(i)); at.set(i, kind); };
  for (let i = 0; i < VOLUME.disconnects; i += 1) pick("disconnect");
  for (let i = 0; i < VOLUME.restarts; i += 1) pick("restart");
  let committed = 0, disconnects = 0, restarts = 0;
  while (committed < VOLUME.mutations) {
    // Mostly single-mutation commands; an occasional larger command builds a backlog past the queue bound.
    const size = Math.min(VOLUME.mutations - committed, random() < 0.01 ? 1 + Math.floor(random() * 1_027) : 1 + Math.floor(random() * 3));
    const before = committed;
    await f.batch(size); committed += size; f.hub.notify();
    await sub.pump();
    for (const [index, kind] of at) {
      if (index <= before || index > committed) continue;
      if (kind === "disconnect") { await sub.drop(); disconnects += 1; await sub.open(); }
      else { if (sub.client !== null) await sub.drop(); await f.restart(); restarts += 1; await sub.open(); }
    }
  }
  const committedSeqs = (await f.store.all("SELECT seq FROM events ORDER BY seq")).map((row) => row.seq);
  assert.equal(committedSeqs.length, VOLUME.mutations);
  const head = committedSeqs[committedSeqs.length - 1];
  f.hub.notify();
  await until(() => { void sub.pump(); return sub.last === head; }, `subscriber reaches head ${head}`);
  await sub.pump();
  const result = audit(sub.received, committedSeqs);
  t.diagnostic(`M4-C14 resume ${JSON.stringify({ seed: SEED, ...result, disconnects, restarts, resumes: sub.resumes, overruns: sub.overruns })}`);
  assert.equal(disconnects, VOLUME.disconnects); assert.equal(restarts, VOLUME.restarts);
  assert.equal(result.skipped, 0); assert.equal(result.reordered, 0); assert.equal(result.foreign, 0);
  // Resume is from the last applied cursor, so no event is in flight across a gap: duplicates are bounded by the interruptions.
  assert.ok(result.duplicates <= VOLUME.disconnects + VOLUME.restarts, `duplicates ${result.duplicates}`);
  assert.deepEqual(sub.client.violations, []);
});

test(`M4-C14: ${VOLUME.expired} resumes from unavailable cursors all get E_CURSOR_EXPIRED and leave no subscription`, { timeout: 60_000 }, async (t) => {
  const f = await eventEndpoint(t); await f.batch(5);
  const head = (await f.store.query("events.bounds")).head;
  const client = await f.connect([], "cli"); let expired = 0;
  for (let i = 0; i < VOLUME.expired; i += 1) {
    // Alternate the two unavailable kinds the hub must refuse: a cursor minted by another
    // install, and one past this store's head (a store restored to an older copy).
    const after = i % 2 === 0 ? encodeEventCursor(1 + (i % head), "another-install") : encodeEventCursor(head + 1 + i, SCOPE);
    const reply = await client.request("event.subscribe", { after, types: null });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    if (reply.error.code === "E_CURSOR_EXPIRED") expired += 1;
  }
  t.diagnostic(`M4-C14 expired ${JSON.stringify({ trials: VOLUME.expired, expired })}`);
  assert.equal(expired, VOLUME.expired); assert.equal(f.hub.size, 0); assert.deepEqual(client.violations, []);
});

test(`M4-C14: ${VOLUME.held} subscribers held past event_queue_max get event.overrun, then resume with 0 skipped`, { timeout: FULL ? 10 * 60_000 : 60_000 }, async (t) => {
  // The queue bound is lowered to 16 so a hold is cheap to build; the overrun path does not
  // depend on the bound's value (the 1,024 default is covered by the 1,027-event storage test).
  const f = await eventEndpoint(t, { eventQueueMax: HELD_QUEUE_MAX }); const random = prng(SEED ^ 0x4e1d);
  let overrun = 0, clean = 0;
  for (let i = 0; i < VOLUME.held; i += 1) {
    // Activation can read before the subscribe response reaches the client.
    // Capture the baseline before opening, so that completed read also counts.
    const reads = f.pageReads;
    const sub = new Subscriber(f); await sub.open();
    await until(() => f.pageReads > reads, "activation read");
    const first = (await f.store.query("events.bounds")).head;
    // Held: commits past the bound land before the hub is told, so the backlog exceeds the queue.
    await f.batch(HELD_QUEUE_MAX + 1 + Math.floor(random() * 32));
    const head = (await f.store.query("events.bounds")).head;
    f.hub.notify();
    await until(() => { void sub.pump(); return sub.last === head; }, `held subscriber ${i} resumes to head`);
    await sub.pump();
    if (sub.overruns >= 1) overrun += 1;
    const expected = []; for (let seq = first + 1; seq <= head; seq += 1) expected.push(seq);
    const result = audit(sub.received, expected);
    if (result.skipped === 0 && result.reordered === 0 && result.duplicates === 0) clean += 1;
    await sub.drop();
  }
  t.diagnostic(`M4-C14 held ${JSON.stringify({ trials: VOLUME.held, overrun, clean })}`);
  assert.equal(overrun, VOLUME.held); assert.equal(clean, VOLUME.held);
});
