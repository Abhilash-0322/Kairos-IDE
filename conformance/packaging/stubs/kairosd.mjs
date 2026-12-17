#!/usr/bin/env node
// Stub kairosd (KAI-008). Proves the coordinator unit runs from the versioned
// runtime folder on the standalone Node, and that better-sqlite3 loads there.
// It starts the PTY host on demand through launchd, as M13 section 6 requires.
// With the Rust host (manifest host_impl "portable-pty") it also does what the
// Node stub host does for itself: it writes the host token, connects over M2 as
// the controller, and spawns the one agent session with pty.spawn.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { LABEL_PREFIX, hostImplOf, m2Connect, runtimeLayout, refuseOutsideRuntime, ensurePrivateDir, writeJsonAtomic, serve, request, logLine } from "../lib/common.js";

const layout = runtimeLayout(import.meta.url);
refuseOutsideRuntime(layout, "kairosd");
ensurePrivateDir(layout.run);

const Database = createRequire(import.meta.url)(path.join(layout.rt, "native", "better-sqlite3"));
const db = new Database(":memory:");
const sqlite = db.prepare("select sqlite_version() as v").get().v;
db.exec("create virtual table probe using fts5(body); insert into probe values ('kairos packaging');");
const fts5 = db.prepare("select count(*) as n from probe where probe match 'packaging'").get().n === 1;

const startedAt = new Date().toISOString();
const ptySocket = path.join(layout.run, "pty.sock");
const kspSocket = path.join(layout.run, "ksp.sock");
const hostImpl = hostImplOf(layout.rt);
const rustHost = hostImpl === "portable-pty";

const status = { name: "kairosd", pid: process.pid, execPath: process.execPath, rt: layout.rt, version: layout.version, node: process.version, sqlite, fts5, hostImpl, startedAt };
writeJsonAtomic(path.join(layout.run, "kairosd.json"), status);
logLine(layout, "kairosd", `started from ${layout.rt} on ${process.execPath}; sqlite ${sqlite}, fts5 ${fts5}`);

// M1 sections 4.4 and 5.1: the coordinator writes the 0600 host token before
// it starts the host. A running host read its token once at start, so an
// existing token is kept, never replaced.
const tokenFile = path.join(layout.run, "pty.token");
function ensureToken() {
  try {
    fs.writeFileSync(tokenFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    return "written";
  } catch (error) {
    if (error.code === "EEXIST") return "kept";
    throw error;
  }
}

function startHost() {
  if (rustHost) {
    logLine(layout, "kairosd", `host token ${ensureToken()}`);
  }
  if (process.env.KAIROS_NO_LAUNCHCTL === "1" || process.platform !== "darwin") {
    return "skipped";
  }
  try {
    execFileSync("launchctl", ["kickstart", `gui/${process.getuid()}/${LABEL_PREFIX}.kairos-pty`], { stdio: "ignore" });
    return "kickstarted";
  } catch (error) {
    logLine(layout, "kairosd", `kickstart kairos-pty failed: ${error.message}`);
    return "failed";
  }
}

// ---- Rust host: one M2 controller link, opened lazily and reopened when it drops.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let link = null;
let linking = null;
// Each new controller link takes a higher controller_epoch than any before it
// (M2 section 5.2), so a restarted kairosd fences the one it replaces.
const epochFile = path.join(layout.run, "controller-epoch");
function nextEpoch() {
  let last = 0;
  try {
    last = Number(fs.readFileSync(epochFile, "utf8")) || 0;
  } catch {
    // First start.
  }
  writeJsonAtomic(epochFile, last + 1);
  return last + 1;
}
function hostLink() {
  if (link && !link.isClosed()) return Promise.resolve(link);
  linking ??= (async () => {
    const token = fs.readFileSync(tokenFile, "utf8");
    // The host is on demand, so its socket can lag the kickstart.
    const deadline = Date.now() + 10_000;
    const epoch = nextEpoch(); // One per link, not per retry.
    for (;;) {
      try {
        link = await m2Connect(ptySocket, { token, epoch });
        writeJsonAtomic(epochFile, link.epoch); // E_FENCED may have raised it.
        logLine(layout, "kairosd", `host link up: ${link.welcome.host?.impl} pid ${link.welcome.host?.pid}, controller_epoch ${link.epoch}`);
        return link;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(200);
      }
    }
  })().finally(() => (linking = null));
  return linking;
}

// The one agent session. pty.spawn is idempotent on its key and parameters
// (M2 section 7.3), so a restarted kairosd adopts the agent instead of starting
// a second one. "exec sleep" keeps the PTY child's PID as the agent's PID.
const AGENT = { session_id: "6b616972-6f73-4000-8000-000000000001", runtime_epoch: 1 };
async function spawnAgent() {
  const res = await (await hostLink()).request("pty.spawn", {
    ...AGENT,
    cols: 80,
    rows: 24,
    argv: ["/bin/sh", "-c", "echo kairos-agent-ready; exec sleep 86400"],
    cwd: layout.support,
    env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", PWD: layout.support },
    lease_gen: 1,
    model: null,
  });
  logLine(layout, "kairosd", res.ok ? `agent session pid ${res.body.pid} (${res.body.created ? "spawned" : "adopted"})` : `pty.spawn refused: ${res.error.code} ${res.error.message}`);
}

const LIVE = new Set(["running", "terminating", "exiting"]);
function termPidOf(hostPid) {
  try {
    return Number(execFileSync("pgrep", ["-P", String(hostPid), "-f", "kairos-term/main.js"], { encoding: "utf8" }).split("\n")[0]) || null;
  } catch {
    return null;
  }
}

// The same shape the Node stub host's hello returns, read through M2.
async function rustHostView() {
  const l = await hostLink();
  const listed = await l.request("session.list");
  if (!listed.ok) return { ok: false, error: listed.error.code };
  const host = l.welcome.host ?? {};
  return {
    ok: true,
    name: "kairos-pty",
    impl: host.impl,
    pid: host.pid,
    hostInstanceId: l.welcome.host_instance_id,
    controllerEpoch: l.epoch,
    sessions: listed.body.sessions.filter((s) => LIVE.has(s.state)).map((s) => ({ pid: s.pid, session_id: s.session_id, runtime_epoch: s.runtime_epoch, state: s.state })),
    term: { pid: termPidOf(host.pid) },
  };
}

// host.drain ends every session, stops kairos-term, and exits the host (M2
// section 6.1, M1 section 6.3). Wait for the exit inside kairos-services' 5 s
// request.
async function rustDrain() {
  const l = await hostLink();
  const res = await l.request("host.drain", { approval_id: "kairos-services-remove", grace_ms: 500 });
  if (!res.ok) return { ok: false, error: res.error.code };
  const exited = await Promise.race([new Promise((resolve) => l.socket.once("close", () => resolve(true))), sleep(3500).then(() => false)]);
  return { ok: true, drained: true, sessions: res.body.sessions, hostExited: exited };
}

async function hostCall(message) {
  try {
    if (rustHost) {
      return message.op === "drain" ? await rustDrain() : await rustHostView();
    }
    return await request(ptySocket, message);
  } catch (error) {
    return { ok: false, error: error.code || error.message };
  }
}

const server = serve(kspSocket, async (message) => {
  switch (message.op) {
    case "hello":
      return { ok: true, ...status };
    case "sessions": {
      const host = await hostCall({ op: "hello" });
      return { ok: true, live: host.ok ? host.sessions.length : 0, host };
    }
    case "drain":
      return { ok: true, host: await hostCall({ op: "drain" }) };
    default:
      return { ok: false, error: `unknown op ${message.op}` };
  }
});

// The host is on demand; the coordinator starts it once it is listening.
server.on("listening", () => {
  logLine(layout, "kairosd", `listening; host ${startHost()}`);
  if (rustHost) {
    spawnAgent().catch((error) => logLine(layout, "kairosd", `agent spawn failed: ${error.message}`));
  }
});

function stop(signal) {
  logLine(layout, "kairosd", `stopping on ${signal}`);
  server.close();
  process.exit(0);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
