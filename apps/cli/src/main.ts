#!/usr/bin/env node
// The `kairos` binary: runs one command and exits with its code (EXIT in errors.ts).
import { run } from "./cli.js";

const code = await run(process.argv.slice(2), {
  io: { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) },
  stdin: process.stdin,
  stdout: process.stdout,
});
process.exitCode = code;
