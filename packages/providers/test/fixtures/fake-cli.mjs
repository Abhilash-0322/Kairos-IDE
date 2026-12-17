#!/usr/bin/env node
// M8-C13's scripted fake CLI: prints a banner and a prompt, echoes each input line, and exits on
// "quit". It has no hooks, no transcript, and no identity, like any CLI under the generic adapter.
import { createInterface } from "node:readline";

process.stdout.write("fake-cli 1.0 (KAI-036 fixture)\r\n> ");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "quit") process.exit(0);
  process.stdout.write(`fake-cli: ${line}\r\n> `);
});
rl.on("close", () => process.exit(0));
