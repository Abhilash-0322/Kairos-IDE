// The packaging stubs against the real Rust PTY host, without launchd: the
// kairos-pty plist's own ProgramArguments start the host, kairosd writes its
// token and spawns the agent over M2, a restarted kairosd adopts that agent,
// and the drain kairos-services remove --drain uses ends the host. The
// update/uninstall drill runs the same path through launchd.
// Needs KAIROS_PTY_BIN (a kairos-pty binary); skipped otherwise.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { copyStubs } from "../../../apps/desktop/scripts/assemble-daemon-payload.mjs";

const hostBin = process.env.KAIROS_PTY_BIN;
const skip = hostBin ? false : "needs a PTY host binary in KAIROS_PTY_BIN (build services/kairos-pty/rust and point KAIROS_PTY_BIN at it)";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const commandOf = (pid) => {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

async function until(what, fn, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

// <support>/runtime/<version>/ laid out as the payload is, with host_impl portable-pty.
function runtime() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kpkg-")));
  const support = join(root, "Kairos");
  const rt = join(support, "runtime", "0.0.1");
  mkdirSync(join(rt, "node", "bin"), { recursive: true });
  copyStubs(rt, { ptyHost: "rust" });
  symlinkSync(process.execPath, join(rt, "node", "bin", "node"));
  mkdirSync(join(rt, "kairos-pty"));
  symlinkSync(hostBin, join(rt, "kairos-pty", "kairos-pty"));
  const storage = createRequire(new URL("../../../packages/storage/package.json", import.meta.url));
  mkdirSync(join(rt, "native"));
  symlinkSync(dirname(storage.resolve("better-sqlite3/package.json")), join(rt, "native", "better-sqlite3"));
  writeFileSync(join(rt, "manifest.json"), `${JSON.stringify({ version: "0.0.1", host_impl: "portable-pty", files: [] })}\n`);
  return { root, support, rt };
}

const children = new Set();
const dirs = [];
after(async () => {
  for (const pid of children) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function start(argv, env = {}) {
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore", env: { ...process.env, KAIROS_NO_LAUNCHCTL: "1", ...env } });
  child.unref();
  children.add(child.pid);
  return child;
}

test("the stubs drive the Rust host over M2: token, spawn, adoption by a restarted kairosd, and drain", { skip, timeout: 90_000 }, async (t) => {
  const { root, support, rt } = runtime();
  dirs.push(root);
  const services = await import(pathToFileURL(join(rt, "bin", "kairos-services.js")).href);
  const common = await import(pathToFileURL(join(rt, "lib", "common.js")).href);
  const ksp = join(support, "run", "ksp.sock");
  const sessions = () => common.request(ksp, { op: "sessions" }, 5000).catch(() => null);

  // 1. kairosd writes a 0600 token before the host starts (M1 sections 4.4 and 5.1).
  const kairosd = start([join(rt, "node", "bin", "node"), join(rt, "kairosd", "main.js")]);
  const tokenFile = join(support, "run", "pty.token");
  await until("pty.token", () => existsSync(tokenFile));
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

  // 2. The host starts from the plist's own ProgramArguments, as launchd would.
  const plist = services.plistFor("kairos-pty", rt);
  const args = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  const argv = args.slice(args.indexOf(join(rt, "kairos-pty", "kairos-pty")), args.indexOf("Interactive"));
  assert.equal(argv[0], join(rt, "kairos-pty", "kairos-pty"), "the plist names the Rust host's binary");
  assert.equal(services.rtNamedBy(plist), rt);
  const host = start(argv);

  // 3. kairosd spawns the agent; kairos-term runs as the host's model child.
  const first = await until("an agent and kairos-term", async () => {
    const reply = await sessions();
    return reply?.ok && reply.live === 1 && reply.host.term.pid ? reply : null;
  });
  t.diagnostic(`host ${first.host.pid}, agent ${first.host.sessions[0].pid}, term ${first.host.term.pid}`);
  assert.equal(first.host.impl, "portable-pty");
  assert.equal(first.host.pid, host.pid);
  assert.match(commandOf(first.host.sessions[0].pid), /^sleep 86400/);
  assert.match(commandOf(first.host.term.pid), new RegExp(`${rt}/kairos-term/main\\.js`));
  for (const pid of [first.host.sessions[0].pid, first.host.term.pid]) children.add(pid);

  // 4. A restarted kairosd adopts the same agent; the host and kairos-term stay.
  process.kill(kairosd.pid, "SIGTERM");
  await until("kairosd to stop", () => !alive(kairosd.pid));
  start([join(rt, "node", "bin", "node"), join(rt, "kairosd", "main.js")]);
  const second = await until("the restarted kairosd's view", async () => {
    const reply = await sessions();
    return reply?.ok && reply.host.controllerEpoch > first.host.controllerEpoch ? reply : null;
  });
  assert.equal(second.live, 1, "no second agent");
  assert.equal(second.host.pid, first.host.pid);
  assert.equal(second.host.sessions[0].pid, first.host.sessions[0].pid);
  assert.equal(second.host.term.pid, first.host.term.pid);

  // 5. The drain kairos-services remove --drain sends ends every session and the host.
  const drained = await common.request(ksp, { op: "drain" }, 5000);
  assert.equal(drained.host.drained, true);
  assert.equal(drained.host.hostExited, true);
  await until("the agent, kairos-term, and host to exit", () => ![host.pid, first.host.sessions[0].pid, first.host.term.pid].some(alive), 5000);
});
