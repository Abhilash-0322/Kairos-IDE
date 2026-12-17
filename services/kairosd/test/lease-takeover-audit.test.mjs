// Outline 2.6 (P2, KAI-062), master plan P12: "many clients may watch; one holds the input lease;
// takeover is explicit and audited". Explicit: lease.acquire without takeover is E_LEASE_HELD.
// Audited: each takeover of a live holder appends one session.lease_taken event to the durable
// journal, naming the new holder, the displaced one, and the new fencing generation. A first
// acquire, an idempotent re-acquire, and an acquire after the holder's connection closed are not
// takeovers and append nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { client, socketPath, startReady, tempSupport, trackHost } from "./helpers.mjs";

const TAIL_HOST = fileURLToPath(new URL("./fixtures/tail-host.mjs", import.meta.url));

async function waitFor(what, predicate, ms = 5_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a takeover is explicit and appends one durable session.lease_taken event; non-takeovers append none", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const host = {};
  trackHost(t, host);
  const proc = await startReady(t, support, [], { hostBin: TAIL_HOST });
  host.pid = proc.trace().find((l) => l.event === "host.start")?.pid;
  const connect = async (role = "desktop") => {
    const c = await client.connect(socketPath(support));
    t.after(() => c.close());
    const hello = await c.request("hello", client.helloBody(proc.token, { role, capabilities: ["terminal.stream", "event.push"] }));
    assert.equal(hello.ok, true, JSON.stringify(hello.error));
    return c;
  };
  const a = await connect();
  const created = await a.request("session.create", { command_id: "lease-audit-1", argv: ["/bin/cat"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-062", agent_id: "lease-audit", resume_argv: null });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  const watcher = await connect();
  assert.equal((await watcher.request("event.subscribe", { after: null, types: null })).ok, true);
  const audits = () => watcher.events.filter((e) => e.type === "event" && e.body.type === "session.lease_taken" && e.body.aggregate_id === key.session_id);

  const first = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal((await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false })).body.lease_gen, first.body.lease_gen, "idempotent re-acquire");

  const b = await connect("cli");
  const held = await b.request("lease.acquire", { ...key, view_id: "view-b", takeover: false });
  assert.equal(held.ok, false);
  assert.equal(held.error.code, "E_LEASE_HELD", "a takeover is never implicit");

  const taken = await b.request("lease.acquire", { ...key, view_id: "view-b", takeover: true });
  assert.equal(taken.ok, true, JSON.stringify(taken.error));
  assert.equal(taken.body.lease_gen, first.body.lease_gen + 1);
  const [audit] = await waitFor("session.lease_taken", () => (audits().length > 0 ? audits() : null));
  assert.equal(audit.body.aggregate_type, "session");
  assert.equal(audit.body.payload.lease_gen, taken.body.lease_gen);
  assert.equal(audit.body.payload.runtime_epoch, key.runtime_epoch);
  assert.deepEqual({ view_id: audit.body.payload.holder.view_id, role: audit.body.payload.holder.role }, { view_id: "view-b", role: "cli" });
  assert.deepEqual({ view_id: audit.body.payload.displaced.view_id, role: audit.body.payload.displaced.role }, { view_id: "view-a", role: "desktop" });
  assert.notEqual(audit.body.payload.holder.connection, audit.body.payload.displaced.connection);

  // The holder's connection closes: the lease ends with it, so the next acquire is not a takeover.
  b.close();
  await b.closed;
  let next;
  for (let i = 0; i < 50; i += 1) {
    next = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
    if (next.ok) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(next.ok, true, JSON.stringify(next.error));
  assert.equal(next.body.lease_gen, taken.body.lease_gen + 1, "the old holder is fenced by a higher generation");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(audits().length, 1, "exactly one audit: only the takeover of a live holder is audited");
});
