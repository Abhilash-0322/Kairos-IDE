#!/usr/bin/env node
// STUB PTY host for harness development only (KAI-010 prep). It is NOT
// kairos-pty and proves nothing about the real host: it uses pipes, not PTYs,
// speaks no M2 protocol, and runs one workload. It exists so the kill-matrix
// harness and heartbeat analysis can be built and self-tested before the Rust
// host (KAI-019) lands on main. `--no-drain` is the naive host that stops
// reading, which SC2 must catch.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));

export function workloadArgv(name, dir) {
  const heartbeat = (interval) => [
    process.execPath,
    join(here, "heartbeat.mjs"),
    "--side-file", join(dir, "heartbeat.side"),
    "--effects-file", join(dir, "effects.log"),
    "--interval-ms", String(interval),
  ];
  switch (name) {
    case "heartbeat": return heartbeat(100);
    case "flood": return heartbeat(0); // Writes 64 KiB as fast as the reader drains it.
    case "idle-shell": return ["/bin/sh"];
    default: return null; // vim and codex need a real PTY host.
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const flag = (name) => args[args.indexOf(name) + 1];
  const dir = flag("--dir");
  const workload = flag("--workload");
  const drain = !args.includes("--no-drain");
  const argv = workloadArgv(workload, dir);
  if (!argv) {
    console.error(`stub-host: workload ${workload} needs a PTY host`);
    process.exit(12);
  }
  const [command, ...rest] = argv;
  const child = spawn(command, rest, { stdio: ["pipe", "pipe", "ignore"] });
  let bytesRead = 0;
  if (drain) {
    child.stdout.on("data", (chunk) => (bytesRead += chunk.length));
  } else {
    child.stdout.pause();
  }
  const status = {
    stub: true,
    host_pid: process.pid,
    host_instance_id: randomUUID(),
    sessions: [{ session_id: randomUUID(), runtime_epoch: 1, workload, pid: child.pid }],
  };
  const statusFile = join(dir, "host-status.json");
  const publish = () => {
    status.bytes_read = bytesRead;
    status.updated_at = Date.now();
    writeFileSync(`${statusFile}.tmp`, JSON.stringify(status));
    renameSync(`${statusFile}.tmp`, statusFile);
  };
  publish();
  setInterval(publish, 200);
  child.on("exit", (code, signal) => {
    status.sessions[0].exit = { code, signal, at: Date.now() };
    publish();
  });
  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
    process.exit(0);
  });
}
