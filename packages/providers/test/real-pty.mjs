// A real kairosd with a real PTY host (KAIROS_PTY_BIN), for M8-C13 and the M8-C7 harness.
// Reuses kairosd's own test helpers read-only (startup, seeded identity store, cleanup order), so
// adapters' launch specs run exactly as kairosd's session.create runs them. Outline 1.7 wires
// adapters into kairosd itself; until then this file is the join.
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KD_TEST = new URL("../../../services/kairosd/test/", import.meta.url);
const { socketPath, startReady, tempSupport, trackHost } = await import(new URL("helpers.mjs", KD_TEST).href);
const { seedIdentityStore } = await import(new URL("identity-store.mjs", KD_TEST).href);
const { ksp } = await import(new URL("../../ksp/dist/index.js", import.meta.url).href);
const SEED = fileURLToPath(new URL("fixtures/identity-seed.json", KD_TEST));

export const HOST_BIN = process.env.KAIROS_PTY_BIN;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(what, predicate, ms = 10_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** For a script: an object with node:test's `after`, run by `close()` in registration order. */
export function scriptScope() {
  const fns = [];
  return { after: (fn) => fns.push(fn), close: async () => { for (const fn of fns) await fn(); } };
}

/** Starts kairosd on a private support root with a seeded identity store and the real host. */
export async function startDaemon(t, hostBin = HOST_BIN) {
  const support = tempSupport(t);
  const copy = join(dirname(support), "identity-seed.json");
  copyFileSync(SEED, copy);
  const seed = await seedIdentityStore(support);
  const host = {};
  trackHost(t, host);
  const proc = await startReady(t, support, ["--test-identity-seed", copy], { hostBin });
  return { support, seed, proc, host, hostPid: () => proc.trace().find((l) => l.event === "host.start")?.pid };
}

/**
 * A desktop connection. `heads` tracks the newest output position streamed per session: kairosd's
 * session.list `head_seq` is a cached host summary (daemon.ts sessionView) that does not move with
 * output, so the heuristic reads the attached view's frames instead (reported to KAI-021).
 */
export async function connect(support, token) {
  const heads = new Map();
  let c;
  const onBinary = (frame) => {
    const id = `${frame.sessionId}/${frame.runtimeEpoch}`;
    heads.set(id, Math.max(heads.get(id) ?? 0, frame.position));
    c?.event("terminal.ack", { session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, view_id: viewIds.get(id) ?? "kai036", through_seq: frame.position });
  };
  c = await ksp.KspClient.connect(socketPath(support), { strict: true, timeoutMs: 20_000, onBinary });
  c.headSeq = (key) => heads.get(`${key.session_id}/${key.runtime_epoch}`) ?? null;
  const hello = await c.hello({ token, role: "desktop", capabilities: ["terminal.stream", "event.push"] });
  if (hello.ok === false) throw new Error(`hello refused: ${JSON.stringify(hello.error)}`);
  return c;
}

/** session.create from a resolved launch spec. Returns the session key. */
export async function createSession(c, commandId, resolved, agent) {
  const res = await c.request("session.create", { command_id: commandId, argv: resolved.argv, cwd: resolved.cwd, env: resolved.env, cols: 100, rows: 30, task_id: agent.task_id, agent_id: agent.agent_id, resume_argv: null });
  if (!res.ok) throw new Error(`session.create refused: ${JSON.stringify(res.error)}`);
  return { session_id: res.body.session_id, runtime_epoch: res.body.runtime_epoch };
}

export async function listed(c, key) {
  const res = await c.request("session.list", {});
  return res.body.sessions.find((s) => s.session_id === key.session_id && s.runtime_epoch === key.runtime_epoch) ?? null;
}

const viewIds = new Map();

/** Attaches a view, so output streams to this connection. */
export async function attach(c, key, viewId = "kai036") {
  viewIds.set(`${key.session_id}/${key.runtime_epoch}`, viewId);
  const res = await c.request("session.attach", { ...key, after_seq: null, view_id: viewId });
  if (!res.ok) throw new Error(`attach refused: ${JSON.stringify(res.error)}`);
}

/** Takes the input lease on an attached view and types `text`. */
export async function typeInto(c, key, text, viewId = "kai036") {
  const lease = await c.request("lease.acquire", { ...key, view_id: viewId, takeover: false });
  if (!lease.ok) throw new Error(`lease refused: ${JSON.stringify(lease.error)}`);
  c.input(key, 1, lease.body.lease_gen, text);
}

export async function terminate(c, key, commandId) {
  return c.request("session.terminate", { ...key, command_id: commandId, grace_ms: 500 });
}
