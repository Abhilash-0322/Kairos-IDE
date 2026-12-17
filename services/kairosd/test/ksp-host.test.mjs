// KSP v1 against kairosd with a real PTY host (KAI-033, outline 1.1).
// Runs only when KAIROS_PTY_BIN names a host binary; the 30-session flood
// rows run only with KAIROS_KSP_FLOOD=1, through `pnpm run heavy` (machine
// safety). DEVELOPMENT EVIDENCE as in host-link.test.mjs: kairosd starts the
// host by a detached spawn, not launchd. No timing number here is evidence.
import assert from "node:assert/strict";
import { copyFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { socketPath, startReady, tempSupport, trackHost } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN";
const floodSkip = skip || (process.env.KAIROS_KSP_FLOOD === "1" ? false : "flood row: set KAIROS_KSP_FLOOD=1 and run through pnpm run heavy");
const opts = { skip, timeout: 60_000 };
const SEED = fileURLToPath(new URL("./fixtures/identity-seed.json", import.meta.url));
const BOTH = ["terminal.stream", "event.push"];

async function waitFor(what, predicate, ms = 10_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function daemon(t, extra = []) {
  const support = tempSupport(t);
  const copy = join(dirname(support), "identity-seed.json");
  copyFileSync(SEED, copy);
  const seed = await seedIdentityStore(support); // Projects, tasks, and agents live in M5 (outline 1.3).
  const host = {};
  trackHost(t, host);
  const args = ["--test-identity-seed", copy, ...extra];
  const proc = await startReady(t, support, args, { hostBin: HOST_BIN });
  return { support, seed, args, host, proc, hostPid: () => proc.trace().find((l) => l.event === "host.start")?.pid };
}

async function open(support, token, { role = "desktop", capabilities = BOTH, protocol, extra, strict = true, onBinary, name } = {}) {
  const c = await ksp.KspClient.connect(socketPath(support), { strict, timeoutMs: 20_000, ...(onBinary ? { onBinary } : {}) });
  const hello = await c.hello({ token, role, capabilities, ...(protocol ? { protocol } : {}), ...(extra ? { extra } : {}), ...(name ? { client: { name, version: "0" } } : {}) });
  return { c, hello };
}

const createBody = (id, argv = ["/bin/cat"], ids = {}) => ({ command_id: id, argv, cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: ids.task_id ?? "kai-033", agent_id: ids.agent_id ?? "dev", resume_argv: null });

async function create(c, id, argv, ids) {
  const res = await c.request("session.create", createBody(id, argv, ids));
  assert.equal(res.ok, true, JSON.stringify(res.error));
  return { session_id: res.body.session_id, runtime_epoch: res.body.runtime_epoch };
}

test("M4-C4 and M1-C16: majors 0 and 2 reach readonly, every Mutation and Stream request is refused with guidance, binary input closes, core reads work, and nothing changes", opts, async (t) => {
  const { support, seed, proc, host, hostPid } = await daemon(t);
  const { c: active } = await open(support, proc.token);
  const keys = [await create(active, "c4-a"), await create(active, "c4-b")];
  host.pid = hostPid();
  const sessionsFile = join(support, "run", "spike-sessions.json");
  const fileBefore = readFileSync(sessionsFile, "utf8");
  const listBefore = (await active.request("session.list", {})).body.sessions.map((s) => [s.session_id, s.runtime_epoch, s.state]);
  const starts = () => proc.trace().filter((l) => l.event === "host.start").length;
  const startsBefore = starts();
  const stateEvents = () => active.events.filter((e) => e.type === "session.state").length;
  const eventsBefore = stateEvents();
  const registry = ksp.kspRegistry();
  const refusedRows = registry.rows.filter((r) => r.kind === "req" && (r.class === "Mutation" || r.class === "Stream"));
  assert.ok(refusedRows.length >= 9, `${refusedRows.length} Mutation and Stream request rows`);
  const validBody = (type) => ksp.loadFixtures().valid.find((f) => f.type === type && f.direction === "request")?.body ?? {};
  for (const major of [0, 2]) {
    const action = major < ksp.PROTOCOL.major ? "update_client" : "restart_daemon";
    // A v2-shaped hello: an unknown role string and extra fields never earn E_SCHEMA.
    const { c, hello } = await open(support, proc.token, { protocol: { major, minor: 3 }, role: `remote-v${major}`, capabilities: ["terminal.stream", "x.v2.feature"], extra: { zz_v2_device: { id: "d1" } }, strict: false });
    assert.equal(hello.error?.code, "E_PROTOCOL_MAJOR", `major ${major}`);
    assert.equal(hello.error.details.action, action);
    assert.ok(hello.error.details.guidance.length > 0);
    assert.deepEqual(hello.error.details.daemon, { major: 1, minor: 0 });
    assert.deepEqual(hello.error.details.client, { major, minor: 3 });
    for (const row of refusedRows) {
      // Valid v1 bodies aimed at live sessions, and v2-shaped empty ones: both are refused before any check that could act.
      for (const body of [{ ...validBody(row.type), ...keys[0] }, { zz_v2: true }]) {
        const res = await c.request(row.type, body);
        assert.equal(res.error?.code, "E_PROTOCOL_MAJOR", `major ${major} ${row.type}`);
        assert.equal(res.error.details.action, action);
        assert.ok(res.error.details.guidance.length > 0);
      }
    }
    assert.equal((await c.request("v2.only.type", {})).error?.code, "E_PROTOCOL_MAJOR", "an unknown type gets the same guidance");
    assert.equal((await c.request("session.list", {})).ok, true);
    assert.equal((await c.request("project.list", { cursor: null, limit: 5 })).body.projects.length, 3 + 1, "the seeded three and the built-in All (KAI-187)");
    assert.equal((await c.request("task.get", { task_id: seed.tasks[0].task_id })).ok, true);
    assert.equal((await c.request("agent.get", { agent_id: seed.agents[0].agent_id })).ok, true);
    assert.deepEqual(c.violations, [], "core read responses keep their v1 schema");
    c.write(ksp.encodeControl({ v: 1, kind: "evt", type: "terminal.ack", body: { ...keys[0], view_id: "x", through_seq: 1 } }));
    c.input(keys[0], 1, 1, "must never reach the PTY");
    await c.closed;
    const closing = c.events.find((e) => e.type === "connection.error");
    assert.equal(closing?.body.code, "E_PROTOCOL_MAJOR", "a binary input frame closes with E_PROTOCOL_MAJOR");
    assert.equal(closing.body.details.action, action);
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(readFileSync(sessionsFile, "utf8"), fileBefore, "the session records are byte-identical");
  const listAfter = (await active.request("session.list", {})).body.sessions.map((s) => [s.session_id, s.runtime_epoch, s.state]);
  assert.deepEqual(listAfter, listBefore, "no session was created, ended, or resumed");
  assert.equal(starts(), startsBefore, "no host start");
  assert.equal(stateEvents(), eventsBefore, "no session.state event was caused");
  for (const key of keys) await active.request("session.terminate", { ...key, command_id: `term-${key.session_id}`, grace_ms: 200 });
  assert.deepEqual(active.violations, []);
});

test("M4-C11 (runtime half): AgentView.runtime is the live session's Key, separate from provider_session_id, and survives a kairosd restart", opts, async (t) => {
  const { support, seed, args, proc, host, hostPid } = await daemon(t);
  const { c } = await open(support, proc.token);
  const launched = new Map();
  for (const agent of seed.agents) launched.set(agent.agent_id, await create(c, `c11-${agent.agent_id}`, ["/bin/cat"], agent));
  host.pid = hostPid();
  const readAgents = async (client) => {
    const out = [];
    for (const agent of seed.agents) out.push((await client.request("agent.get", { agent_id: agent.agent_id })).body.agent);
    return out;
  };
  const before = await readAgents(c);
  for (const view of before) {
    assert.deepEqual(view.runtime, launched.get(view.agent_id), "runtime is the agent's current process generation");
    assert.equal(view.provider_session_id, seed.agents.find((a) => a.agent_id === view.agent_id).provider_session_id, "the provider conversation M5 bound");
    assert.notEqual(view.provider_session_id, view.runtime.session_id, "provider identity is not process identity");
  }
  c.close();
  proc.child.kill("SIGTERM");
  await proc.exit;
  const again = await startReady(t, support, args, { hostBin: HOST_BIN });
  const { c: c2 } = await open(support, again.token);
  const after = await readAgents(c2);
  assert.deepEqual(after, before, "agent IDs and runtimes equal after the restart; the host kept every agent alive");
  for (const key of launched.values()) await c2.request("session.terminate", { ...key, command_id: `c11-term-${key.session_id}`, grace_ms: 200 });
  assert.deepEqual(c2.violations, []);
});

test("M4-C10 with a host: E_STALE_EPOCH, E_MODEL_UNAVAILABLE, and E_SESSION_EXITED carry their table retryable", opts, async (t) => {
  const { support, proc, host, hostPid } = await daemon(t);
  const { c } = await open(support, proc.token);
  const key = await create(c, "c10-a");
  host.pid = hostPid();
  const stale = await c.request("session.attach", { ...key, runtime_epoch: key.runtime_epoch + 1, after_seq: null, view_id: "v" });
  assert.equal(stale.error?.code, "E_STALE_EPOCH");
  assert.equal(stale.error.retryable, false);
  const snapshot = await c.request("terminal.snapshot", { ...key, max_bytes: 4096 });
  assert.equal(snapshot.error?.code, "E_MODEL_UNAVAILABLE");
  await c.request("session.terminate", { ...key, command_id: "c10-term", grace_ms: 200 });
  await c.waitEvent((e) => e.type === "session.state" && e.body.session_id === key.session_id && e.body.state === "exited", 10_000);
  const exited = await c.request("lease.acquire", { ...key, view_id: "v", takeover: false });
  assert.equal(exited.error?.code, "E_SESSION_EXITED");
  assert.equal(exited.error.retryable, false);
  assert.deepEqual(c.violations, []);
});

test("M1 section 8 client_window: a view that never acknowledges resyncs after 2 MiB; an acknowledging view never does", opts, async (t) => {
  const { support, proc, host, hostPid } = await daemon(t);
  const { c: admin } = await open(support, proc.token);
  // Throttled so the host never overruns kairosd: 60 bursts of 50,000 bytes (3 MB), 30 ms apart.
  const producer = ["/bin/sh", "-c", "sleep 1; i=0; while [ $i -lt 60 ]; do head -c 50000 /dev/zero | tr '\\0' a; sleep 0.03; i=$((i+1)); done; sleep 30"];
  const key = await create(admin, "window-1", producer);
  host.pid = hostPid();
  let acked = 0;
  const acking = await open(support, proc.token, {
    name: "kai033-acking",
    onBinary: (frame) => {
      acked += frame.payload.length;
      acking.c.event("terminal.ack", { session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, view_id: "acking", through_seq: frame.position });
    },
  });
  const silent = await open(support, proc.token, { name: "kai033-silent" });
  assert.equal((await acking.c.request("session.attach", { ...key, after_seq: null, view_id: "acking" })).ok, true);
  assert.equal((await silent.c.request("session.attach", { ...key, after_seq: null, view_id: "silent" })).ok, true);
  const resync = await silent.c.waitEvent((e) => e.type === "terminal.resync" && e.body.session_id === key.session_id, 20_000);
  const received = silent.c.binaries.reduce((sum, f) => sum + f.payload.length, 0);
  assert.ok(received <= ksp.SENT_LIMITS.client_window, `the silent view got ${received} bytes, at most client_window`);
  assert.ok(received > ksp.SENT_LIMITS.client_window - 65_536, `and it got close to the window (${received}) before resyncing`);
  assert.ok(resync.body.lost_from_seq > 0);
  await waitFor("the acking view to receive all 3 MB", () => acked >= 3_000_000, 30_000);
  assert.equal(acking.c.events.filter((e) => e.type === "terminal.resync").length, 0, "an acknowledging view never resyncs");
  const trace = proc.trace();
  assert.ok(trace.some((l) => l.event === "ksp.stream.resync" && l.reason === "client_window"), "the resync came from kairosd's window, not a host overrun");
  assert.equal(trace.filter((l) => l.event === "ksp.stream.resync").length, 1);
  await admin.request("session.terminate", { ...key, command_id: "window-term", grace_ms: 200 });
  for (const client of [admin, acking.c, silent.c]) assert.deepEqual(client.violations, []);
});

test("M4-C5 and M4-C9 flood: 30 flooding sessions; a hook and a no-capability client get zero terminal frames; a stalled view gets terminal.resync; input on another connection is still acknowledged", { skip: floodSkip, timeout: 180_000 }, async (t) => {
  const { support, proc, host, hostPid } = await daemon(t);
  const { c: admin } = await open(support, proc.token);
  const flood = ["/bin/sh", "-c", "sleep 2; yes kairos-flood-0123456789 | head -c 3500000; sleep 60"];
  const keys = [];
  for (let i = 0; i < 30; i += 1) keys.push(await create(admin, `flood-${i}`, flood));
  host.pid = hostPid();
  const typist = await create(admin, "typist", ["/bin/cat"]);
  // Observers that must never see terminal frames.
  const hook = await open(support, "fixture-report-token-0", { role: "hook", capabilities: [] });
  assert.equal(hook.hello.ok, true);
  const plain = await open(support, proc.token, { role: "cli", capabilities: ["event.push"] });
  // A view that never acknowledges and stops reading.
  const stalled = await open(support, proc.token, { name: "kai033-stalled" });
  for (const key of keys) assert.equal((await stalled.c.request("session.attach", { ...key, after_seq: null, view_id: "stalled" })).ok, true);
  stalled.c.socket.pause();
  // A healthy view that acknowledges every frame.
  let healthyBytes = 0;
  const healthySessions = new Set();
  const healthy = await open(support, proc.token, {
    name: "kai033-healthy",
    onBinary: (frame) => {
      healthyBytes += frame.payload.length;
      healthySessions.add(frame.sessionId);
      healthy.c.event("terminal.ack", { session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, view_id: "healthy", through_seq: frame.position });
    },
  });
  for (const key of keys) assert.equal((await healthy.c.request("session.attach", { ...key, after_seq: null, view_id: "healthy" })).ok, true);
  // The typist writes during the flood (M4-C9's span is measured by the latency harness, not here).
  const { c: typing } = await open(support, proc.token);
  assert.equal((await typing.request("session.attach", { ...typist, after_seq: null, view_id: "typist" })).ok, true);
  const lease = await typing.request("lease.acquire", { ...typist, view_id: "typist", takeover: false });
  for (let seq = 1; seq <= 200; seq += 1) typing.input(typist, seq, lease.body.lease_gen, `line ${seq}\n`);
  await typing.waitEvent((e) => e.type === "terminal.input_ack" && e.body.through_input_seq === 200 && !e.body.error, 30_000);
  await waitFor("the healthy view to receive output from all 30 flooding sessions", () => healthySessions.size >= 30, 60_000);
  // Let the floods finish (3.5 MB each), so every stalled view has passed client_window.
  await new Promise((r) => setTimeout(r, 15_000));
  stalled.c.socket.resume();
  const resynced = () => new Set(stalled.c.events.filter((e) => e.type === "terminal.resync").map((e) => e.body.session_id));
  await waitFor("every stalled view to resync", () => resynced().size === 30, 30_000).catch((error) => {
    t.diagnostic(`stalled resyncs: ${resynced().size}`);
    throw error;
  });
  const trace = proc.trace();
  const connectionOf = (name) => trace.find((l) => l.event === "ksp.connection.opened" && l.client?.startsWith(name))?.connection;
  const windowResyncs = (name) => trace.filter((l) => l.event === "ksp.stream.resync" && l.reason === "client_window" && l.connection === connectionOf(name)).length;
  t.diagnostic(JSON.stringify({ healthyBytes, healthyResyncs: healthy.c.events.filter((e) => e.type === "terminal.resync").length, stalledWindowResyncs: windowResyncs("kai033-stalled"), healthyWindowResyncs: windowResyncs("kai033-healthy") }));
  // Each stalled view resynced (above), by kairosd's client_window or by a host overrun (M2 F3), whichever came first under the
  // flood. The window path alone is pinned by the throttled test above.
  assert.equal(windowResyncs("kai033-healthy"), 0, "an acknowledging view never trips client_window");
  for (const observer of [hook.c, plain.c]) {
    assert.equal(observer.binaries.length, 0, "zero terminal frames without terminal.stream");
    assert.equal(observer.events.filter((e) => e.type.startsWith("terminal.")).length, 0, "zero terminal events without terminal.stream");
  }
  assert.equal(hook.c.events.length, 0, "a hook with no capabilities receives responses only");
  for (const client of [admin, hook.c, plain.c, healthy.c, typing]) assert.deepEqual(client.violations, []);
  for (const key of [...keys, typist]) await admin.request("session.terminate", { ...key, command_id: `ft-${key.session_id}`, grace_ms: 200 });
  // A state change after plain connected: event.push still delivers session.state, and the hook (no event.push) gets none.
  await plain.c.waitEvent((e) => e.type === "session.state" && e.body.session_id === typist.session_id, 10_000);
  assert.equal(hook.c.events.length, 0, "a hook with no capabilities receives responses only");
  assert.equal(plain.c.binaries.length, 0);
});
