#!/usr/bin/env node
// Heartbeat workload (KAI-010 SC2). Every interval it writes `--bytes` of
// printable output to stdout, then appends "<counter> <epoch_ms>" to the side
// file. The counter is written only after the output write completes, so a
// host that stops reading the PTY stalls the counter and the gap shows it.
// An unread macOS PTY holds only 1,024 bytes (measured 2026-11-05).
//
// On start it appends one "start <pid> <epoch_ms>" line to the effects file.
// Exactly one start line per session proves nothing replayed the command (SC5).
import { appendFileSync, closeSync, openSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

function parse(argv) {
  const options = { sideFile: null, effectsFile: null, intervalMs: 100, bytes: 65_536, durationMs: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    switch (argv[i]) {
      case "--side-file": options.sideFile = value; i += 1; break;
      case "--effects-file": options.effectsFile = value; i += 1; break;
      case "--interval-ms": options.intervalMs = Number(value); i += 1; break;
      case "--bytes": options.bytes = Number(value); i += 1; break;
      case "--duration-ms": options.durationMs = Number(value); i += 1; break;
      default: throw new Error(`heartbeat: unknown argument ${argv[i]}`);
    }
  }
  if (!options.sideFile) throw new Error("heartbeat: --side-file is required");
  return options;
}

/** One chunk of printable lines; each line names the counter so streams can be checked. */
export function payload(counter, bytes) {
  const line = (n) => {
    const head = `hb ${String(counter).padStart(8, "0")} ${String(n).padStart(5, "0")} `;
    return `${head}${"x".repeat(Math.max(0, 126 - head.length))}\r\n`;
  };
  let text = "";
  for (let n = 0; text.length < bytes; n += 1) text += line(n);
  return Buffer.from(text.slice(0, bytes), "latin1");
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms) => Atomics.wait(sleeper, 0, 0, ms);

/** Blocking write that waits out EAGAIN on a non-blocking pipe or PTY. */
function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      if (error.code === "EAGAIN") {
        pause(5);
        continue;
      }
      throw error;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parse(process.argv.slice(2));
  if (options.effectsFile) appendFileSync(options.effectsFile, `start ${process.pid} ${Date.now()}\n`);
  const side = openSync(options.sideFile, "a");
  const started = Date.now();
  let counter = 0;
  let due = performance.now();
  for (;;) {
    counter += 1;
    try {
      writeAll(1, payload(counter, options.bytes));
    } catch (error) {
      // EPIPE or EIO: the reader is gone, so the agent's terminal is gone.
      appendFileSync(options.sideFile, `end ${error.code ?? "error"} ${Date.now()}\n`);
      process.exit(0);
    }
    writeSync(side, `${counter} ${Date.now()}\n`);
    if (options.durationMs && Date.now() - started >= options.durationMs) break;
    due += options.intervalMs;
    const wait = due - performance.now();
    if (wait > 0) pause(wait);
    else due = performance.now(); // Behind schedule: never burst to catch up.
  }
  closeSync(side);
}
