#!/usr/bin/env node
// Stub kairos-services (KAI-008): installs, activates, inspects, and removes the
// two per-user service units from M13 section 6.1, and garbage-collects old
// runtime versions (U6). It runs from <support>/runtime/<version>/bin/ on the
// standalone Node, so "this runtime" is always the folder it was started from.
// macOS only in Phase 0; systemd and Task Scheduler units are Phase P: P.5.
//
// Usage: node kairos-services.js ensure|activate|status|remove [--drain]|gc
// Output: one JSON object on stdout. Exit 0 on success, 3 on a refusal, 1 on error.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LABEL_PREFIX, hostImplOf, m2Connect, runtimeLayout, request } from "../lib/common.js";

export const UNITS = ["kairosd", "kairos-pty"];
export const label = (unit) => `${LABEL_PREFIX}.${unit}`;
const plistPath = (unit, home = os.homedir()) => path.join(home, "Library", "LaunchAgents", `${label(unit)}.plist`);

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// M13 section 6.1, key for key. `rt` is the absolute runtime/<version> path.
// The host's ProgramArguments follow the payload's host_impl (M13 section 4):
// the Rust host's binary, or the Node host's node and main.js. The flags are
// the M2 section 3 flags either way.
export function plistFor(unit, rt, hostImpl = hostImplOf(rt)) {
  const support = path.dirname(path.dirname(rt));
  const node = path.join(rt, "node", "bin", "node");
  const hostFlags = ["--endpoint", path.join(support, "run", "pty.sock"), "--token-file", path.join(support, "run", "pty.token"), "--model", "process", "--model-entry", path.join(rt, "kairos-term", "main.js"), "--node-path", node, "--log-file", path.join(support, "logs", "kairos-pty.log")];
  const host = hostImpl === "portable-pty" ? [path.join(rt, "kairos-pty", "kairos-pty")] : [node, path.join(rt, "kairos-pty", "main.js")];
  const args = unit === "kairosd" ? [node, path.join(rt, "kairosd", "main.js")] : [...host, ...hostFlags];
  const keepAlive = unit === "kairosd" ? "<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>" : "<false/>";
  const throttle = unit === "kairosd" ? "\t<key>ThrottleInterval</key>\n\t<integer>5</integer>\n" : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${label(unit)}</string>
\t<key>ProgramArguments</key>
\t<array>
${args.map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`).join("\n")}
\t</array>
\t<key>RunAtLoad</key>
\t${unit === "kairosd" ? "<true/>" : "<false/>"}
\t<key>KeepAlive</key>
\t${keepAlive}
${throttle}\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>LimitLoadToSessionType</key>
\t<string>Aqua</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(path.join(support, "logs", `${unit}.stderr.log`))}</string>
</dict>
</plist>
`;
}

// The runtime folder a plist names, read back from its first program argument:
// <rt>/node/bin/node, or the Rust host's <rt>/kairos-pty/kairos-pty.
export function rtNamedBy(plistText) {
  const match = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(plistText);
  if (!match) return null;
  const rustHost = `${path.sep}kairos-pty${path.sep}kairos-pty`;
  return match[1].endsWith(rustHost) ? match[1].slice(0, -rustHost.length) : path.dirname(path.dirname(path.dirname(match[1])));
}

const domain = () => `gui/${process.getuid()}`;

function launchctl(args) {
  const run = spawnSync("launchctl", args, { encoding: "utf8" });
  return { code: run.status, out: `${run.stdout}${run.stderr}`.trim() };
}

function serviceState(unit) {
  const printed = launchctl(["print", `${domain()}/${label(unit)}`]);
  if (printed.code !== 0) {
    return { loaded: false, pid: null };
  }
  const pid = /^\s*pid = (\d+)$/m.exec(printed.out);
  return { loaded: true, pid: pid ? Number(pid[1]) : null, state: /^\s*state = (.+)$/m.exec(printed.out)?.[1] ?? null };
}

function writePlist(unit, rt) {
  const file = plistPath(unit);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, plistFor(unit, rt), { mode: 0o644 });
  fs.renameSync(tmp, file);
  return file;
}

function bootstrap(unit) {
  const result = launchctl(["bootstrap", domain(), plistPath(unit)]);
  if (result.code !== 0) {
    throw new Error(`launchctl bootstrap ${label(unit)} failed (${result.code}): ${result.out}`);
  }
}

function bootout(unit) {
  if (serviceState(unit).loaded) {
    const result = launchctl(["bootout", `${domain()}/${label(unit)}`]);
    if (result.code !== 0 && serviceState(unit).loaded) {
      throw new Error(`launchctl bootout ${label(unit)} failed (${result.code}): ${result.out}`);
    }
  }
}

// Installs missing units for this runtime and starts kairosd. Never rewrites an
// existing unit: switching versions is activation's job (U4, U5).
function ensure(layout) {
  const actions = {};
  for (const unit of UNITS) {
    if (!fs.existsSync(plistPath(unit))) {
      writePlist(unit, layout.rt);
      actions[unit] = "wrote plist";
    }
    const state = serviceState(unit);
    if (!state.loaded) {
      bootstrap(unit);
      actions[unit] = `${actions[unit] ?? ""} bootstrapped`.trim();
    } else if (unit === "kairosd" && !state.pid) {
      launchctl(["kickstart", `${domain()}/${label(unit)}`]);
      actions[unit] = "kickstarted";
    }
  }
  return { actions };
}

// U4: points kairosd at this runtime and restarts that unit only.
// U5: rewrites kairos-pty only while no host runs; otherwise it stays deferred.
function activate(layout) {
  writePlist("kairosd", layout.rt);
  bootout("kairosd");
  bootstrap("kairosd");
  const host = serviceState("kairos-pty");
  let pty;
  if (host.pid) {
    pty = `deferred: host pid ${host.pid} still runs ${rtNamedBy(fs.readFileSync(plistPath("kairos-pty"), "utf8"))}`;
  } else {
    writePlist("kairos-pty", layout.rt);
    bootout("kairos-pty");
    bootstrap("kairos-pty");
    pty = "rewritten";
  }
  return { kairosd: "rewritten and restarted", pty };
}

function status() {
  const units = {};
  for (const unit of UNITS) {
    const file = plistPath(unit);
    const exists = fs.existsSync(file);
    units[unit] = { plist: exists ? file : null, rt: exists ? rtNamedBy(fs.readFileSync(file, "utf8")) : null, ...serviceState(unit) };
  }
  return { units };
}

// The Rust host speaks M2, so with kairosd unreachable the count comes from M2
// session.list. M2 has no read-only role, so this takes the controller role: if
// kairosd is alive but timed out, its link is superseded, and its next call
// reconnects at a higher epoch through the E_FENCED retry.
async function rustHostLive(layout) {
  const link = await m2Connect(path.join(layout.run, "pty.sock"), { token: fs.readFileSync(path.join(layout.run, "pty.token"), "utf8") });
  try {
    const listed = await link.request("session.list");
    if (!listed.ok) throw new Error(listed.error.code);
    return { ok: true, sessions: listed.body.sessions.filter((s) => ["running", "terminating", "exiting"].includes(s.state)) };
  } finally {
    link.close();
  }
}

// The host impl that runs is the one the host unit names, not necessarily this runtime's.
function runningHostImpl(layout) {
  const file = plistPath("kairos-pty");
  return hostImplOf(fs.existsSync(file) ? rtNamedBy(fs.readFileSync(file, "utf8")) : layout.rt);
}

async function liveSessions(layout) {
  for (const [socket, read] of [
    ["ksp.sock", (reply) => reply.live],
    ["pty.sock", (reply) => reply.sessions.length],
  ]) {
    try {
      const reply =
        socket === "pty.sock" && runningHostImpl(layout) === "portable-pty"
          ? await rustHostLive(layout)
          : await request(path.join(layout.run, socket), socket === "ksp.sock" ? { op: "sessions" } : { op: "hello" });
      if (reply.ok) {
        return { live: read(reply), via: socket };
      }
    } catch {
      // Try the next endpoint.
    }
  }
  return { live: 0, via: "none reachable" };
}

// M13 section 6.4. Refusal changes nothing. Drain needs a live coordinator, so
// it runs before kairosd stops. User data under <support> is always kept.
async function remove(layout, drain) {
  const sessions = await liveSessions(layout);
  if (sessions.live > 0 && !drain) {
    return { refused: true, reason: `${sessions.live} live session(s) via ${sessions.via}; rerun with --drain to end them`, sessions };
  }
  let drained = null;
  if (sessions.live > 0) {
    drained = await request(path.join(layout.run, "ksp.sock"), { op: "drain" }, 5000);
  }
  for (const unit of UNITS) {
    bootout(unit);
    fs.rmSync(plistPath(unit), { force: true });
  }
  return { refused: false, sessions, drained, removed: UNITS.map(label), kept: layout.support };
}

export function compareVersions(a, b) {
  const pa = a.split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const pb = b.split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === pb[i]) continue;
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// U6: delete a version only when no unit names it, no process runs from it,
// and it is not one of the two newest.
function gc(layout) {
  const versions = fs
    .readdirSync(layout.runtimeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort(compareVersions);
  const newest = new Set(versions.slice(-2));
  const named = new Set(UNITS.map((unit) => (fs.existsSync(plistPath(unit)) ? rtNamedBy(fs.readFileSync(plistPath(unit), "utf8")) : null)).filter(Boolean));
  const commands = execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" });
  const decisions = {};
  for (const version of versions) {
    const rt = path.join(layout.runtimeDir, version);
    const reasons = [];
    if (newest.has(version)) reasons.push("one of the two newest");
    if (named.has(rt)) reasons.push("named by a unit");
    if (commands.includes(`${rt}/`)) reasons.push("a process runs from it");
    if (reasons.length === 0) {
      fs.rmSync(rt, { recursive: true, force: true });
      decisions[version] = "deleted";
    } else {
      decisions[version] = `kept: ${reasons.join(", ")}`;
    }
  }
  return { decisions };
}

async function main(argv) {
  const layout = runtimeLayout(import.meta.url);
  const [command, ...flags] = argv;
  if (process.platform !== "darwin" && command !== "gc") {
    throw new Error(`${command} is macOS-only in Phase 0; ${process.platform} units are Phase P: P.5`);
  }
  switch (command) {
    case "ensure":
      return ensure(layout);
    case "activate":
      return activate(layout);
    case "status":
      return status();
    case "remove":
      return remove(layout, flags.includes("--drain"));
    case "gc":
      return gc(layout);
    default:
      throw new Error("usage: kairos-services ensure|activate|status|remove [--drain]|gc");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (result) => {
      process.stdout.write(`${JSON.stringify({ ok: !result.refused, rt: runtimeLayout(import.meta.url).rt, ...result })}\n`);
      process.exit(result.refused ? 3 : 0);
    },
    (error) => {
      process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
      process.exit(1);
    },
  );
}

