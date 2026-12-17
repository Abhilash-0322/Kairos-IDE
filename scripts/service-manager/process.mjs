// Linux without a systemd user session (a container, or a plain `su` shell): the two
// services as detached processes. Nothing restarts them after a crash or a reboot;
// `kairos-services ensure` starts them again. The interface is described in index.mjs.
//
// Each definition is <support>/run/<unit>.service.json, and the pid is kept beside it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rtNamedByArguments, runtimeDirectory, serviceArguments, socketDirectory } from "../service-units.mjs";

const NAMES = { host: "kairos-pty", coordinator: "kairosd" };
const STOP_MS = 15_000;
const pidFile = (unit, ctx) => join(ctx.support, "run", `${NAMES[unit]}.service.pid`);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const available = () => ({ ok: true, reason: null });

export const file = (unit, ctx) => join(ctx.support, "run", `${NAMES[unit]}.service.json`);

export function render(unit, ctx) {
  const env = ctx.env ?? process.env;
  const args = serviceArguments(unit, ctx.runtime, ctx.support, { endpoint: join(socketDirectory(ctx.support, env, ctx.home), "pty.sock") });
  const runtimeDir = runtimeDirectory(env);
  const extra = {
    ...(runtimeDir ? { XDG_RUNTIME_DIR: runtimeDir } : {}),
    ...(unit === "coordinator" ? { KAIROS_PTY_START_COMMAND: JSON.stringify([join(ctx.runtime, "node/bin/node"), join(ctx.runtime, "bin/kairos-services.js"), "start-host"]) } : {}),
  };
  return `${JSON.stringify({ args, env: extra, log: join(ctx.support, "logs", `${NAMES[unit]}.stderr.log`) }, null, 2)}\n`;
}

export function install(unit, ctx, text = render(unit, ctx)) {
  const path = file(unit, ctx);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
  return path;
}

/** A process's start time from /proc, so a reused pid is never taken for the service. Null when it is gone. */
function startTime(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? null : fields[19];
  } catch {
    return null;
  }
}

export function status(unit, ctx) {
  const loaded = existsSync(file(unit, ctx));
  try {
    const saved = JSON.parse(readFileSync(pidFile(unit, ctx), "utf8"));
    if (saved.start !== null && startTime(saved.pid) === saved.start) return { loaded, pid: saved.pid, output: "" };
  } catch { /* never started, or an unreadable pid file */ }
  return { loaded, pid: null, output: "" };
}

export function kick(unit, ctx) {
  if (status(unit, ctx).pid) return;
  const { args, env, log } = JSON.parse(readFileSync(file(unit, ctx), "utf8"));
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  const stderr = openSync(log, "a", 0o600);
  try {
    const child = spawn(args[0], args.slice(1), { cwd: "/", detached: true, env: { ...(ctx.env ?? process.env), ...env }, stdio: ["ignore", "ignore", stderr] });
    child.on("error", () => {}); // Reported below: no pid means it did not start.
    if (!child.pid) throw new Error(`${NAMES[unit]} could not be started from ${args[0]}`);
    child.unref();
    writeFileSync(pidFile(unit, ctx), JSON.stringify({ pid: child.pid, start: startTime(child.pid) }), { mode: 0o600 });
  } finally {
    closeSync(stderr);
  }
}

export function start(unit, ctx) {
  if (unit === "coordinator") kick(unit, ctx);
}

export function stop(unit, ctx) {
  const { pid } = status(unit, ctx);
  if (pid) {
    process.kill(pid, "SIGTERM");
    for (const until = Date.now() + STOP_MS; status(unit, ctx).pid; pause(50)) {
      if (Date.now() > until) throw new Error(`${NAMES[unit]} (pid ${pid}) is still running ${STOP_MS} ms after SIGTERM`);
    }
  }
  rmSync(pidFile(unit, ctx), { force: true });
}

export const remove = (unit, ctx) => rmSync(file(unit, ctx), { force: true });

export function runtimeOf(text) {
  try { return rtNamedByArguments(JSON.parse(text).args); } catch { return null; }
}
