// M1 section 8 writer-lease rules (KAI-012, refined 2026-11-15 to mirror M4
// section 6.4 at KAI-022 12d6cc0), as a unit. host-link.test.mjs runs the
// same rules end to end over KSP against a real host.
import assert from "node:assert/strict";
import { test } from "node:test";

const { LeaseTable } = await import(new URL("../dist/lease.js", import.meta.url).href);
const key = { session_id: "s-1", runtime_epoch: 1 };

test("rule 2: the holder's own re-acquire is idempotent and keeps lease_gen", () => {
  const leases = new LeaseTable();
  const a = {};
  assert.deepEqual(leases.acquire(key, a, "v-a", false, 4), { ok: true, lease_gen: 5 }, "a new holder raises the session's generation by 1");
  assert.deepEqual(leases.acquire(key, a, "v-a", false), { ok: true, lease_gen: 5 });
  assert.deepEqual(leases.acquire(key, a, "v-a", true), { ok: true, lease_gen: 5 }, "takeover by the holder itself changes nothing");
});

test("rules 1 and 2: a holder change raises lease_gen by 1, and a second view on the same connection is a different holder", () => {
  const leases = new LeaseTable();
  const a = {};
  const first = leases.acquire(key, a, "v-a", false);
  assert.deepEqual(leases.acquire(key, a, "v-other", false), { ok: false, code: "E_LEASE_HELD" });
  assert.deepEqual(leases.acquire(key, a, "v-other", true), { ok: true, lease_gen: first.lease_gen + 1 });
});

test("rule 3: a live holder refuses another connection without takeover, and takeover fences the old holder", () => {
  const leases = new LeaseTable();
  const a = {};
  const b = {};
  const first = leases.acquire(key, a, "v-a", false);
  assert.deepEqual(leases.acquire(key, b, "v-b", false), { ok: false, code: "E_LEASE_HELD" });
  const second = leases.acquire(key, b, "v-b", true);
  assert.equal(second.lease_gen, first.lease_gen + 1);
  assert.equal(leases.check(key, a, first.lease_gen), "E_LEASE_FENCED", "the old holder is fenced");
  assert.equal(leases.check(key, b, second.lease_gen), null);
});

test("rule 4: a non-holder presenting the current lease_gen is fenced", () => {
  const leases = new LeaseTable();
  const a = {};
  const b = {};
  const { lease_gen } = leases.acquire(key, a, "v-a", false);
  assert.equal(leases.check(key, b, lease_gen), "E_LEASE_FENCED");
  assert.equal(leases.check(key, a, lease_gen), null);
});

test("rule 4: input with a stale or missing lease_gen is refused", () => {
  const leases = new LeaseTable();
  const a = {};
  const { lease_gen } = leases.acquire(key, a, "v-a", false);
  assert.equal(leases.check(key, a, lease_gen - 1), "E_LEASE_FENCED");
  assert.equal(leases.check(key, a, undefined), "E_LEASE_FENCED");
  assert.equal(leases.check({ session_id: "s-2", runtime_epoch: 1 }, a, lease_gen), "E_LEASE_FENCED", "no lease on another session");
  assert.equal(leases.check({ ...key, runtime_epoch: 2 }, a, lease_gen), "E_LEASE_FENCED", "a new runtime epoch has its own lease");
});

test("rule 4: after the holder's connection closes nothing is accepted, and the next client acquires without takeover at lease_gen + 1", () => {
  const leases = new LeaseTable();
  const a = {};
  const b = {};
  const first = leases.acquire(key, a, "v-a", false);
  assert.deepEqual(leases.releaseConnection(a), [key]);
  assert.equal(leases.check(key, a, first.lease_gen), "E_LEASE_FENCED", "the closed holder is fenced");
  assert.equal(leases.check(key, b, first.lease_gen), "E_LEASE_FENCED", "nobody holds it until the next acquire");
  assert.deepEqual(leases.acquire(key, b, "v-b", false), { ok: true, lease_gen: first.lease_gen + 1 });
});

test("rule 5: a fresh table holds no lease, and adoption's fence raises past the host's generation with no holder", () => {
  const leases = new LeaseTable(); // A restarted kairosd starts empty.
  const a = {};
  assert.equal(leases.check(key, a, 3), "E_LEASE_FENCED");
  assert.equal(leases.fence(key, 3), 4);
  assert.equal(leases.check(key, a, 4), "E_LEASE_FENCED", "the fence names no holder");
  assert.deepEqual(leases.acquire(key, a, "v-a", false), { ok: true, lease_gen: 5 });
});

test("releasing a connection that holds nothing changes nothing", () => {
  const leases = new LeaseTable();
  const a = {};
  leases.acquire(key, a, "v-a", false);
  assert.deepEqual(leases.releaseConnection({}), []);
  assert.equal(leases.check(key, a, leases.generation(key)), null);
});

test("KAI-089: abandon clears only the holder this acquire wrote and keeps the raised lease_gen", () => {
  const leases = new LeaseTable();
  const a = {};
  const b = {};
  const first = leases.acquire(key, a, "v-a", false);
  assert.equal(leases.abandon(key, a, "v-a", first.lease_gen), true, "the host did not apply it: no holder");
  assert.equal(leases.holder(key), null);
  assert.equal(leases.generation(key), first.lease_gen, "the generation never goes down");
  assert.equal(leases.check(key, a, first.lease_gen), "E_LEASE_FENCED", "an abandoned acquire cannot write");
  const second = leases.acquire(key, b, "v-b", false);
  assert.deepEqual(second, { ok: true, lease_gen: first.lease_gen + 1 }, "the next acquire needs no takeover");
  assert.equal(leases.abandon(key, a, "v-a", first.lease_gen), false, "a stale abandon leaves a later holder alone");
  assert.equal(leases.abandon(key, b, "v-b", first.lease_gen), false, "an abandon at another generation changes nothing");
  assert.equal(leases.holder(key)?.connection, b);
});
