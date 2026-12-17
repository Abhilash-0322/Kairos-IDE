// M20 sections 4 and 6 (KAI-042, outline 1.9):
//   M20-C13 attention.list (P-7) returns exactly the open host records, across pages, through
//           kairosd's registered handler over real M5 storage.
//   M20-C9  a reader resuming from its cursor 100 times gets each attention.* event once.
//   M20-C12 (expiry half) subscribe-then-read ends with exactly the open records; read-then-
//           subscribe misses one, which shows the fixture detects the gap.
// C9 and C12 run against the events table, the durable source event.subscribe streams from. The
// KSP stream itself (event.subscribe, event.overrun, E_CURSOR_EXPIRED) is outline 2.1's (KAI-038);
// its runs of these criteria are pending until it lands.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const { HandlerRegistry, KspFailure } = await import(new URL("../dist/ksp/handlers.js", import.meta.url).href);
const { registerAttention, storageAttentionSource } = await import(new URL("../dist/ksp/attention.js", import.meta.url).href);

let store;
let task;
before(async () => {
  store = await openIdentityStore();
  ({ task } = await seed(store));
});
after(async () => store?.close());

const fault = (args) => store.apply("attention.raise_fault", args);
async function running() {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  return s;
}
const raise = (s, reason, summary) => store.run("attention.raise", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, reason, summary });
const ack = (attention_id) => store.run("attention.acknowledge", { attention_id }, { client_role: "desktop" });

function listHandler() {
  const registry = new HandlerRegistry();
  registerAttention(registry, async () => storageAttentionSource(store.storage, STORAGE_CODES));
  const { handler } = registry.get("attention.list");
  const request = { connectionId: 1, socket: null, role: "cli", capabilities: new Set(), binding: null, readonly: false };
  return (body) => handler(request, body);
}
const failure = (expected) => (error) => error instanceof KspFailure && error.error.code === expected;

test("M20-C13: with 1 host_unresponsive and 3 unmanaged open and 2 resolved, attention.list returns exactly the 4 open ones across pages of 2, in 20 of 20 runs", async () => {
  await fault({ reason: "host_unresponsive" });
  const open = [1, 2, 3].map(() => `pty-${randomUUID()}`);
  for (const id of open) await fault({ reason: "unmanaged", host_session_id: id });
  for (let i = 0; i < 2; i += 1) {
    const id = `pty-${randomUUID()}`;
    await fault({ reason: "unmanaged", host_session_id: id });
    await store.apply("attention.resolve_fault", { reason: "unmanaged", host_session_id: id });
  }
  // An agent-scoped record is never in the host snapshot.
  await raise(await running(), "other", "an agent record");
  const expected = (await store.all("SELECT id FROM attention WHERE scope = 'host' AND resolved_at IS NULL ORDER BY raised_at, id")).map((r) => r.id);
  assert.equal(expected.length, 4);

  const list = listHandler();
  let runs = 0;
  for (let run = 0; run < 20; run += 1) {
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const page = await list({ scope: "host", open: true, cursor, limit: 2 });
      assert.ok(page.records.length <= 2);
      seen.push(...page.records.map((r) => r.attention_id));
      for (const r of page.records) assert.equal(r.scope, "host");
      cursor = page.next_cursor;
      pages += 1;
    } while (cursor !== null);
    assert.deepEqual(seen, expected);
    assert.equal(pages, 2);
    runs += 1;
  }
  const kinds = (await list({ scope: "host", open: true, cursor: null, limit: 10 })).records.map((r) => r.reason).sort();
  assert.deepEqual(kinds, ["host_unresponsive", "unmanaged", "unmanaged", "unmanaged"]);
  console.log(`# M20-C13 attention.list: runs=${runs}/20 open_host=4 resolved_excluded=2`);
});

test("M20 section 4: attention.list refuses anything but scope host with open true, and a foreign cursor, with E_INVALID_ARGUMENT", async () => {
  const list = listHandler();
  await assert.rejects(list({ scope: "agent", open: true, cursor: null, limit: 2 }), failure("E_INVALID_ARGUMENT"));
  await assert.rejects(list({ scope: "host", open: false, cursor: null, limit: 2 }), failure("E_INVALID_ARGUMENT"));
  await assert.rejects(list({ scope: "host", open: true, cursor: "not-ours", limit: 2 }), failure("E_INVALID_ARGUMENT"));
  await assert.rejects(list({ scope: "host", open: true, cursor: null, limit: 501 }), failure("E_INVALID_ARGUMENT"));
});

const attentionEventsAfter = (seq, limit) => store.all("SELECT seq, type, aggregate_id FROM events WHERE seq > ? AND type LIKE 'attention.%' ORDER BY seq LIMIT ?", seq, limit);

test("M20-C9: a reader resuming from its cursor 100 times receives each attention.* event once", async () => {
  const s = await running();
  const start = (await store.all("SELECT coalesce(max(seq), 0) AS s FROM events"))[0].s;
  let cursor = start;
  const delivered = [];
  for (let reconnect = 0; reconnect < 100; reconnect += 1) {
    // Commits land between reconnects: a raise, an update, or an acknowledgment.
    const r = await raise(s, reconnect % 3 === 0 ? "incomplete" : "other", `raise ${reconnect}`);
    if (reconnect % 7 === 6) await ack(r.attention_id);
    // The reader takes a short page, then drops: it resumes from the last seq it received.
    const page = await attentionEventsAfter(cursor, 1 + (reconnect % 3));
    for (const e of page) delivered.push(e.seq);
    if (page.length > 0) cursor = page.at(-1).seq;
  }
  for (let page = await attentionEventsAfter(cursor, 50); page.length > 0; page = await attentionEventsAfter(cursor, 50)) {
    for (const e of page) delivered.push(e.seq);
    cursor = page.at(-1).seq;
  }
  const all = (await store.all("SELECT seq FROM events WHERE seq > ? AND type LIKE 'attention.%' ORDER BY seq", start)).map((e) => e.seq);
  assert.ok(all.length >= 100);
  assert.equal(new Set(delivered).size, delivered.length, "no event delivered twice");
  assert.deepEqual(delivered, all, "every event delivered, in order");
  console.log(`# M20-C9 resume: reconnects=100 events=${all.length} duplicates=0 missing=0`);
});

/** A client holding open records: each event is a signal to re-read its record (M20 section 7 rule 6). */
async function reread(held, events) {
  for (const e of events) {
    const record = await store.query("attention.get", { attention_id: e.aggregate_id });
    if (record === null || record.resolved_at !== null) held.delete(e.aggregate_id);
    else held.set(record.attention_id, record);
  }
  return held;
}

test("M20-C12 (expiry half): 20 of 20 subscribe-then-read clients end holding exactly the open records; 20 of 20 read-then-subscribe clients miss record A", async () => {
  let exact = 0;
  let detected = 0;
  for (let trial = 0; trial < 20; trial += 1) {
    const sb = await running();
    const b = (await raise(sb, "other", `B ${trial}`)).attention_id;
    const sa = await running();
    const commitBetween = async () => {
      const a = (await raise(sa, "incomplete", `A ${trial}`)).attention_id;
      await ack(b);
      return a;
    };
    const openNow = async () => new Map((await store.query("attention.open", { task_id: task.task_id })).map((r) => [r.attention_id, r]));

    // M4 section 7.5 order: subscribe at the head, then read the snapshot, then apply events.
    const head = (await store.all("SELECT coalesce(max(seq), 0) AS s FROM events"))[0].s;
    const a = await commitBetween();
    const held = await reread(await openNow(), await attentionEventsAfter(head, 1000));
    const truth = await openNow();
    assert.deepEqual([...held.keys()].sort(), [...truth.keys()].sort());
    assert.ok(held.has(a) && !held.has(b));
    exact += 1;

    // The reverse order reads first, so the commit between the steps is never seen.
    const sb2 = await running();
    const b2 = (await raise(sb2, "other", `B2 ${trial}`)).attention_id;
    const stale = await openNow();
    const sa2 = await running();
    const a2 = (await raise(sa2, "incomplete", `A2 ${trial}`)).attention_id;
    await ack(b2);
    const lateHead = (await store.all("SELECT coalesce(max(seq), 0) AS s FROM events"))[0].s;
    const heldLate = await reread(stale, await attentionEventsAfter(lateHead, 1000));
    if (!heldLate.has(a2) && heldLate.has(b2)) detected += 1;
  }
  console.log(`# M20-C12 expiry order: subscribe_first_exact=${exact}/20 read_first_gap_detected=${detected}/20 (overrun half pending KAI-038 event.subscribe)`);
  assert.equal(exact, 20);
  assert.equal(detected, 20);
});
