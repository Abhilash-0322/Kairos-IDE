#!/usr/bin/env node
// Stub kairos-pty (KAI-008). Proves the PTY host unit runs from the versioned
// runtime folder, that node-pty and its spawn-helper work from the staged copy,
// and holds one live "agent" session plus a kairos-term child (D1: C) so the
// update drill can show that neither changes when the app updates.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { runtimeLayout, refuseOutsideRuntime, ensurePrivateDir, writeJsonAtomic, serve, logLine } from "../lib/common.js";

const layout = runtimeLayout(import.meta.url);
refuseOutsideRuntime(layout, "kairos-pty");
ensurePrivateDir(layout.run);

const pty = createRequire(import.meta.url)(path.join(layout.rt, "native", "node-pty"));
const spawnHelper = path.join(layout.rt, "native", "node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");

const sessions = [];
let ready = false;
// "exec sleep" makes the PTY child's PID the agent's PID for the whole run.
const agent = pty.spawn("/bin/sh", ["-c", "echo kairos-agent-ready; exec sleep 86400"], { name: "xterm-256color", cols: 80, rows: 24, cwd: layout.support, env: { PATH: "/usr/bin:/bin" } });
agent.onData((data) => {
  if (!ready && data.includes("kairos-agent-ready")) {
    ready = true;
    logLine(layout, "kairos-pty", `agent session ${agent.pid} ready through ${spawnHelper}`);
  }
});
agent.onExit(({ exitCode, signal }) => logLine(layout, "kairos-pty", `agent ${agent.pid} exited code ${exitCode} signal ${signal}`));
sessions.push(agent);

// D1: C. The host owns kairos-term as a separate process on the same Node.
const term = spawn(process.execPath, [path.join(layout.rt, "kairos-term", "main.js")], { stdio: ["pipe", "ignore", "ignore"] });

const status = () => ({
  name: "kairos-pty",
  pid: process.pid,
  execPath: process.execPath,
  rt: layout.rt,
  version: layout.version,
  spawnHelper,
  agentReady: ready,
  sessions: sessions.map((s) => ({ pid: s.pid })),
  term: { pid: term.pid },
});

const server = serve(path.join(layout.run, "pty.sock"), (message) => {
  switch (message.op) {
    case "hello":
      return { ok: true, ...status() };
    case "drain":
      for (const session of sessions.splice(0)) {
        session.kill("SIGHUP");
      }
      setTimeout(() => stop("drain"), 200);
      return { ok: true, drained: true };
    default:
      return { ok: false, error: `unknown op ${message.op}` };
  }
});
server.on("listening", () => {
  writeJsonAtomic(path.join(layout.run, "kairos-pty.json"), status());
  logLine(layout, "kairos-pty", `started from ${layout.rt} on ${process.execPath}; agent ${agent.pid}, term ${term.pid}`);
});

function stop(reason) {
  logLine(layout, "kairos-pty", `stopping: ${reason}`);
  for (const session of sessions) {
    session.kill("SIGHUP");
  }
  term.kill("SIGTERM");
  server.close();
  process.exit(0);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
