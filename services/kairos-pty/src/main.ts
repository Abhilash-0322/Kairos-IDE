#!/usr/bin/env node
// kairos-pty, node-pty candidate (M2). Exit codes follow M2 section 3.
import { readFileSync } from "node:fs";
import { SchemaRegistry } from "@kairos/ksp/pty";
import { EXIT, parseConfig } from "./config.js";
import { Host } from "./host.js";
import { Log } from "./log.js";
import { installThreadGuard } from "./session.js";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--version") {
  console.log(`kairos-pty ${manifest.version}`);
  process.exit(0);
}

const config = parseConfig(args);
if (typeof config === "string") {
  console.error(`kairos-pty: ${config}`);
  process.exit(EXIT.invalidConfig);
}

let token: string;
try {
  token = readFileSync(config.tokenFile, "utf8");
} catch {
  console.error("kairos-pty: token file unreadable");
  process.exit(EXIT.tokenUnreadable);
}
if (!/^[0-9a-f]{64}$/.test(token)) {
  console.error("kairos-pty: token file must hold 64 lowercase hex characters and no newline");
  process.exit(EXIT.tokenUnreadable);
}

let log: Log;
try {
  log = new Log(config.logFile);
} catch {
  console.error("kairos-pty: log file unwritable");
  process.exit(EXIT.invalidConfig);
}
installThreadGuard(log);

const host = new Host(config, token, log, new SchemaRegistry(), manifest.version, (code) => process.exit(code));

process.on("uncaughtException", (error) => {
  log.write("internal_error", { message: error.message });
  process.exit(EXIT.internal);
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => host.osStop(signal));
}

const refused = await host.listen();
if (refused !== null) {
  process.exit(refused);
}
