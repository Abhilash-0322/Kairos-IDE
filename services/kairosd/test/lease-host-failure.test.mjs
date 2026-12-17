// KAI-089: a lease.acquire that does not complete leaves no holder (M4 section 6.4 rules 2 and 3).
// On 2026-11-24 a throwaway kairosd kept a writer lease no live connection held after host-link
// reconnects, and every lease.acquire without takeover answered E_LEASE_HELD until restart
// (FQ KAI-056 agent log, "kairosd stale-lease repro"). Two paths wrote such a holder:
//   1. leaseAcquire recorded the holder, then the host's lease.set failed, timed out, or lost its
//      link. The client got an error, nothing was traced, and the holder stayed.
//   2. lease.acquire runs in a connection's serial queue, which keeps running after the
//      connection closes. An acquire that ran after its connection's close recorded a holder
//      nothing would ever release.
// After either, a second connection must acquire without takeover, and lease_gen never goes
// down: it stays above every generation kairosd sent the host.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { client, socketPath, startReady, tempSupport, trackHost } from "./helpers.mjs";

const TAIL_HOST = fileURLToPath(new URL("./fixtures/tail-host.mjs", import.meta.url));

async function waitFor(what, predicate, ms = 10_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** kairosd on the scripted tail host, which logs each lease.set it receives to GATE_HOST_LOG. */
async function setup(t, extra = []) {
  const support = tempSupport(t);
  const hostLog = join(support, "..", "host.jsonl");
  const previous = process.env.GATE_HOST_LOG;
  process.env.GATE_HOST_LOG = hostLog; // Inherited by kairosd and so by the host it spawns.
  t.after(() => {
    if (previous === undefined) delete process.env.GATE_HOST_LOG;
    else process.env.GATE_HOST_LOG = previous;
  });
  const host = {};
  trackHost(t, host);
  const proc = await startReady(t, support, extra, { hostBin: TAIL_HOST });
  const connect = async () => {
    // The hang case waits out kairosd's 15 s host request timeout (unchanged), so allow longer.
    const c = await client.connect(socketPath(support), { timeoutMs: 30_000 });
    t.after(() => c.close());
    const hello = await c.request("hello", client.helloBody(proc.token, { capabilities: ["terminal.stream", "event.push"] }));
    assert.equal(hello.ok, true, JSON.stringify(hello.error));
    return c;
  };
  const hostLeaseSets = () => {
    let text = "";
    try {
      text = readFileSync(hostLog, "utf8");
    } catch {
      return [];
    }
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "lease.set");
  };
  return { proc, host, connect, hostLeaseSets };
}

async function createSession(c, id, marker) {
  const created = await c.request("session.create", { command_id: id, argv: ["/bin/cat", marker], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-089", agent_id: id, resume_argv: null });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  return { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
}

/** Acquires, retrying only while the host link is down (E_HOST_LOST); any other answer is returned. */
async function acquireOnceLinked(c, key, viewId, takeover) {
  return waitFor(`lease.acquire ${viewId}`, async () => {
    const res = await c.request("lease.acquire", { ...key, view_id: viewId, takeover });
    return res.ok || res.error.code !== "E_HOST_LOST" ? res : null;
  }, 20_000);
}

for (const fault of ["fail", "drop", "hang"]) {
  test(`a lease.acquire whose host lease.set ${fault === "fail" ? "fails" : fault === "drop" ? "loses the host link" : "times out"} leaves no holder; another connection acquires without takeover at a higher lease_gen`, { timeout: 90_000 }, async (t) => {
    const { proc, connect, hostLeaseSets } = await setup(t);
    const a = await connect();
    const key = await createSession(a, `lease-${fault}`, `TAIL:lease-${fault}-1`);

    const failed = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
    assert.equal(failed.ok, false, "the host never applied this lease, so the acquire must not report success");
    const attempted = await waitFor("the faulted lease.set on the host", () => hostLeaseSets().find((e) => e.fault === fault));
    assert.equal(proc.trace().some((l) => l.event === "lease.acquired"), false, "no lease.acquired for an acquire the host did not apply");

    // Connection A stays open and idle: it must not hold the lease.
    const b = await connect();
    const got = await acquireOnceLinked(b, key, "view-b", false);
    assert.equal(got.ok, true, `takeover:false after a failed acquire: ${JSON.stringify(got.error)}`);
    assert.ok(got.body.lease_gen > attempted.lease_gen, `lease_gen never goes down: got ${got.body.lease_gen}, the failed acquire sent ${attempted.lease_gen}`);
    const gens = hostLeaseSets().map((e) => e.lease_gen);
    assert.deepEqual(gens, [...gens].sort((x, y) => x - y), `generations sent to the host only rise: ${gens.join(",")}`);
    assert.equal(gens.at(-1), got.body.lease_gen, "the host holds B's generation");

    // B is a real holder now: A without takeover is refused, and a closed B releases it.
    const held = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
    assert.equal(held.ok, false);
    assert.equal(held.error.code, "E_LEASE_HELD");
    b.close();
    await b.closed;
    const after = await waitFor("A acquires after B closes", async () => {
      const res = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
      return res.ok ? res : null;
    });
    assert.equal(after.body.lease_gen, got.body.lease_gen + 1);
  });
}

test("a lease.acquire that runs after its connection closed records no holder", { timeout: 60_000 }, async (t) => {
  // Every request handler waits 400 ms first, so the acquire runs from the serial queue after close.
  const { proc, connect } = await setup(t, ["--test-request-delay-ms", "400"]);
  const a = await connect();
  const key = await createSession(a, "lease-closed", "TAIL:none");
  a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false }).catch(() => {}); // Its answer never arrives.
  await new Promise((r) => setTimeout(r, 50));
  a.close();
  await a.closed;
  await new Promise((r) => setTimeout(r, 800)); // A's queued acquire has run by now.
  assert.equal(proc.trace().filter((l) => l.event === "lease.released").length, 0, "A held nothing when it closed");

  const b = await connect();
  const got = await b.request("lease.acquire", { ...key, view_id: "view-b", takeover: false });
  assert.equal(got.ok, true, `takeover:false after the only other client closed: ${JSON.stringify(got.error)}`);
});
