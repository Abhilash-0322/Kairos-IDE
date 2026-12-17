// Keeper exit check, real Rust host: every session's keeper must be gone once
// its session ends, on each exit path. The keeper is the parent of the
// command's PID. Exit 0 when no recorded keeper is alive at the end.
// Usage: pnpm run check:keeper-exit (after cargo build --release -p kairos-pty)
const REPO = process.argv[2] ?? process.cwd();
const H = await import(`${REPO}/conformance/pty/lib/harness.mjs`);
const { execFileSync } = await import("node:child_process");
const ppid = (pid) => Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const argvOf = (pid) => { try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
const keepers = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function session(host, c, argv) {
  const key = { session_id: H.uuid(), runtime_epoch: 1 };
  const response = await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv, cwd: REPO, env: H.baseEnv(REPO), lease_gen: 1, model: null });
  await c.subscribe(key, { mode: "lossy", from: "oldest", priority: "normal", autoAck: true });
  const keeper = ppid(response.pid);
  if (!argvOf(keeper).includes("--kairos-session-keeper") || ppid(keeper) !== host.pid) throw new Error(`keeper structure for ${response.pid}: ${keeper} ${argvOf(keeper)}`);
  keepers.push({ keeper, cmd: response.pid, path: argv.join(" ").slice(0, 40) });
  return { key, pid: response.pid, keeper };
}
const results = [];
const gone = async (label, pids, ms = 3_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && pids.some(alive)) await sleep(20);
  const left = pids.filter(alive);
  results.push({ label, ok: left.length === 0, left });
};
// A. paths inside one host
{
  const host = await H.startHost({ model: "none", name: "rust" });
  const c = await host.connect();
  const a = await session(host, c, ["/bin/sh", "-c", "echo hi; sleep 0.3; exit 3"]);
  await c.waitExit(a.key, 10_000); await gone("normal exit", [a.keeper]);
  const b = await session(host, c, ["/bin/sh", "-c", "trap '' HUP; (trap '' HUP; while :; do printf w; sleep 0.01; done) & sleep 0.3; exit 0"]);
  const eb = await c.waitExit(b.key, 10_000); await gone("hup-ignoring writer survives", [b.keeper]);
  for (const p of eb.exit?.survivors ?? []) { try { process.kill(p, "SIGKILL"); } catch {} }
  const t = await session(host, c, ["/bin/sleep", "60"]);
  await c.request("pty.terminate", { ...t.key, grace_ms: 500 });
  await c.waitExit(t.key, 10_000); await gone("terminate", [t.keeper]);
  const k = await session(host, c, ["/bin/sleep", "60"]);
  process.kill(k.pid, "SIGKILL");
  await c.waitExit(k.key, 10_000); await gone("command killed from outside", [k.keeper]);
  const x = await session(host, c, ["/bin/sleep", "60"]);
  process.kill(x.keeper, "SIGKILL");
  await c.waitExit(x.key, 10_000); await gone("keeper killed from outside", [x.keeper]);
  try { process.kill(x.pid, "SIGKILL"); } catch {}
  await c.close();
  // B. graceful host stop (SIGTERM) with a live session
  const g = await (async () => { const c2 = await host.connect(); const s = await session(host, c2, ["/bin/sleep", "60"]); return s; })();
  process.kill(host.pid, "SIGTERM");
  await Promise.race([host.exited, sleep(15_000)]);
  await gone("host SIGTERM, live session", [g.keeper], 15_000);
  await host.stop();
}
// C. host SIGKILL with a live session: the keeper sees EOF on its socket and exits
{
  const host = await H.startHost({ model: "none", name: "rust" });
  const c = await host.connect();
  const s = await session(host, c, ["/bin/sleep", "60"]);
  process.kill(host.pid, "SIGKILL");
  await gone("host SIGKILL, live session", [s.keeper]);
  try { process.kill(s.pid, "SIGKILL"); } catch {}
  await host.stop();
}
const left = keepers.filter((k) => alive(k.keeper));
console.log(JSON.stringify({ results, keepers: keepers.length, keepers_alive_at_end: left }, null, 1));
process.exit(results.every((r) => r.ok) && left.length === 0 ? 0 : 1);
