// Starts an isolated Kairos stack for the latency harness: a copy of the Rust PTY
// host with the production terminal model (kairos-term), then kairosd attached
// to it, both on a fresh temporary support root under /tmp. Nothing touches
// the user's real support directory, sockets, or Focus Queue data. The launch
// follows services/kairosd/test/model-reattach.test.mjs (host first, with
// --model process, then kairosd adopting it); readiness uses the KAI-010
// survival client's waitForReady.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO_ROOT } from "../budget/lib/common.mjs";
import { descendants, hostBinary } from "../budget/lib/pty-host.mjs";

export const KAIROSD_MAIN = join(REPO_ROOT, "services/kairosd/dist/main.js");
export const MODEL_ENTRY = join(REPO_ROOT, "services/kairos-term/main.mjs");
const TERMINAL_STATE_DIST = join(REPO_ROOT, "packages/terminal-state/dist/index.js");
const survival = await import(new URL("../../conformance/survival/client/ksp-client.mjs", import.meta.url).href);

/** What the harness needs before it can start; each missing piece names its fix. */
export function preflight(env = process.env) {
  const problems = [];
  let source = null;
  try {
    source = hostBinary(env);
  } catch (error) {
    problems.push(error.message);
  }
  if (source && !existsSync(source)) {
    problems.push(`no PTY host binary at ${source}; set KAIROS_PTY_BIN to a release kairos-pty (cargo build --release -p kairos-pty, through pnpm run heavy)`);
  }
  if (!existsSync(KAIROSD_MAIN)) {
    problems.push(`kairosd is not built (${KAIROSD_MAIN}); run node_modules/.bin/tsc -b services/kairosd`);
  }
  if (!existsSync(TERMINAL_STATE_DIST)) {
    problems.push(`packages/terminal-state/dist is missing, so the model process cannot start; run node_modules/.bin/tsc -b packages/terminal-state (or pnpm run build)`);
  }
  return { source, problems };
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function killTree(pid) {
  if (!pid) return;
  let tree = [];
  try {
    tree = descendants(pid);
  } catch {
    // ps failed; fall through to the group kill.
  }
  for (const child of [...tree].reverse()) {
    try {
      process.kill(child, "SIGKILL");
    } catch {}
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function bounded(stream, limit = 1 << 20) {
  let text = "";
  stream.on("data", (chunk) => {
    text += chunk;
    if (text.length > limit) text = text.slice(-limit);
  });
  return () => text;
}

/**
 * Starts the host copy and kairosd. Returns { support, token, kspPath, hostPid, kairosdPid,
 * hostInfo, stop }. `stop()` is idempotent and always removes the temporary root.
 */
export async function startStack({ source, nodePath = realpathSync(process.execPath), log = () => {} } = {}) {
  // macOS limits socket paths to 104 bytes, so the root sits directly under /tmp.
  const root = realpathSync(mkdtempSync("/tmp/kr4lat-"));
  const support = join(root, "s");
  const run = join(support, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  mkdirSync(join(support, "logs"), { recursive: true, mode: 0o700 });
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  // Never run a binary out of a shared cargo target: run a private copy.
  const bin = join(root, "kairos-pty");
  copyFileSync(source, bin);
  chmodSync(bin, 0o755);
  const hostInfo = { source, sha256: sha256(bin) };
  const endpoint = join(run, "pty.sock");
  const tokenFile = join(run, "pty.token");
  writeFileSync(tokenFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const hostLog = join(root, "host.log");
  const state = { host: null, kairosd: null, kairosdExit: null, stopped: false };
  const stop = async () => {
    if (state.stopped) return;
    state.stopped = true;
    if (state.kairosd && state.kairosd.exitCode === null && state.kairosd.signalCode === null) {
      state.kairosd.kill("SIGTERM");
      const done = await Promise.race([state.kairosdExit.then(() => true), sleep(5_000, false)]);
      if (!done) killTree(state.kairosd.pid);
    }
    if (state.host) killTree(state.host.pid);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        await sleep(100);
      }
    }
  };
  try {
    const hostArgs = ["--endpoint", endpoint, "--token-file", tokenFile, "--model", "process", "--model-entry", MODEL_ENTRY, "--node-path", nodePath, "--log-file", hostLog];
    state.host = spawn(bin, hostArgs, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    const hostErr = bounded(state.host.stderr, 65_536);
    const hostExit = new Promise((resolve) => state.host.once("exit", (code, signal) => resolve(code ?? signal)));
    // The model child must report ready, or terminal.snapshot answers E_MODEL_UNAVAILABLE.
    const ready = await Promise.race([
      (async () => {
        const until = performance.now() + 30_000;
        while (performance.now() < until) {
          if (existsSync(hostLog)) {
            const lines = readFileSync(hostLog, "utf8").split("\n").filter(Boolean);
            for (const line of lines) {
              try {
                const row = JSON.parse(line);
                if (row.event === "model_ready") return row;
              } catch {}
            }
          }
          await sleep(50);
        }
        throw new Error(`the host's model process never logged model_ready within 30 s; is packages/terminal-state/dist built? host stderr: ${hostErr().slice(-2000)}`);
      })(),
      hostExit.then((code) => {
        throw new Error(`PTY host exited early (${code}): ${hostErr().slice(-2000)}`);
      }),
    ]);
    hostInfo.modelPid = ready.pid;
    log(`host ${state.host.pid} up (model ${ready.pid})`);
    const env = { ...process.env, HOME: home, KAIROS_DEVELOPMENT_STEWARD: "0", KAIROS_FQ_SUPPORT: join(root, "no-focus-queue") };
    // kairosd adopts the running host; it must never start one of its own or validate sends in strict test mode.
    for (const name of ["KAIROS_PTY_BIN", "KAIROS_PTY_LAUNCHD_LABEL", "KAIROS_KSP_STRICT"]) delete env[name];
    state.kairosd = spawn(nodePath, [KAIROSD_MAIN, "--support", support], { stdio: ["ignore", "ignore", "pipe"], env });
    const kairosdErr = bounded(state.kairosd.stderr);
    state.kairosdExit = new Promise((resolve) => state.kairosd.once("exit", (code, signal) => resolve(code ?? signal)));
    const kspPath = join(run, "ksp.sock");
    const until = performance.now() + 30_000;
    let token = null;
    for (;;) {
      if (state.kairosd.exitCode !== null) throw new Error(`kairosd exited ${state.kairosd.exitCode}: ${kairosdErr().slice(-2000)}`);
      try {
        token = survival.readToken(support);
        const probe = await survival.waitForReady(kspPath, token, { deadlineMs: 2_000 });
        probe.client.close();
        break;
      } catch (error) {
        if (performance.now() > until) throw new Error(`kairosd not ready within 30 s: ${error.message}; ${kairosdErr().slice(-2000)}`);
        await sleep(50);
      }
    }
    log(`kairosd ${state.kairosd.pid} ready at ${kspPath}`);
    return {
      root,
      support,
      home,
      token,
      kspPath,
      hostPid: state.host.pid,
      kairosdPid: state.kairosd.pid,
      hostInfo,
      alive: () => state.host.exitCode === null && state.host.signalCode === null && state.kairosd.exitCode === null && state.kairosd.signalCode === null,
      kairosdStderr: kairosdErr,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
