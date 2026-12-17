// Terminate-then-respawn check, real Rust host. It has the shape of the case
// that killed a new session on the Node host:
// - Terminate a session with grace_ms 0. Its command ignores SIGTERM and SIGHUP,
//   so the host's force-kill loop runs.
// - The moment stream.exit arrives, spawn the next session. macOS often gives it
//   the device the old one just freed.
// The force-kill loop matches processes by terminal device. If it walked after
// the device changed hands, it would kill the new session. Each new session is
// the victim of the next round, so it must still be running, with both its
// keeper and its command alive, when its own terminate comes.
// Usage: pnpm run check:terminate-respawn [rounds] (after cargo build --release -p kairos-pty)
const REPO = process.cwd();
const ROUNDS = Number(process.argv[2] ?? 60);
const H = await import(`${REPO}/conformance/pty/lib/harness.mjs`);
const { execFileSync } = await import("node:child_process");
const ps = (pid, field) => { try { return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ARGV = ["/bin/sh", "-c", "trap '' TERM HUP; exec /bin/sleep 60"];

const host = await H.startHost({ model: "none", name: "rust" });
const c = await host.connect();
async function spawn() {
  const key = { session_id: H.uuid(), runtime_epoch: 1 };
  const response = await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv: ARGV, cwd: REPO, env: H.baseEnv(REPO), lease_gen: 1, model: null });
  await c.subscribe(key, { mode: "lossy", from: "oldest", priority: "normal", autoAck: true });
  const pid = response.pid;
  return { key, pid, keeper: Number(ps(pid, "ppid")), tty: ps(pid, "tty") };
}
const failures = [];
let reused = 0;
let forced = 0;
let current = await spawn();
const all = [current];
try {
  for (let round = 0; round < ROUNDS; round += 1) {
    // Give the previous round's force loop time to run on, if it is going to.
    await sleep(round === 0 ? 50 : 300);
    const ended = c.stream(current.key).exit;
    if (ended || !alive(current.pid) || !alive(current.keeper)) {
      failures.push({ round, session: current.key.session_id, tty: current.tty, exit: ended ?? null, cmd_alive: alive(current.pid), keeper_alive: alive(current.keeper) });
      break;
    }
    await c.request("pty.terminate", { ...current.key, grace_ms: 0 });
    const exit = await c.waitExit(current.key, 10_000);
    if (exit.exit?.reason === "terminated") forced += 1;
    const next = await spawn();
    if (next.tty === current.tty) reused += 1;
    current = next;
    all.push(current);
  }
  if (failures.length === 0) {
    // The last session faces only the last force loop; give it 1.5 s.
    await sleep(1_500);
    const ended = c.stream(current.key).exit;
    if (ended || !alive(current.pid) || !alive(current.keeper)) {
      failures.push({ round: ROUNDS, session: current.key.session_id, tty: current.tty, exit: ended ?? null, cmd_alive: alive(current.pid), keeper_alive: alive(current.keeper) });
    }
  }
} finally {
  await c.request("pty.terminate", { ...current.key, grace_ms: 0 }).catch(() => {});
  await c.waitExit(current.key, 10_000).catch(() => {});
  await c.close();
  await host.stop();
}
const leftover = all.flatMap((s) => [s.pid, s.keeper]).filter(alive);
console.log(JSON.stringify({ rounds: ROUNDS, terminated: forced, next_session_reused_device: reused, failures, processes_left: leftover }, null, 1));
process.exit(failures.length === 0 && leftover.length === 0 ? 0 : 1);
