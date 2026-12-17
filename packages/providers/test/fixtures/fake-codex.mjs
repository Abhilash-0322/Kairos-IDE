#!/usr/bin/env node
// A scripted fake Codex for M8-C7's harness dry run (KAI-036). No network, no login, no model.
// It mimics what the harness reads from a real codex-cli 0.165.0:
//   - `--version` prints `codex-cli 0.165.0`;
//   - a run writes $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local time>-<thread_id>.jsonl, first a
//     session_meta record, then event_msg task_started and task_complete records per turn
//     (record names from KAI-026's draft section 3.3);
//   - `resume <id>` continues that thread; `/quit` on its own line exits 0.
// It also writes $CODEX_HOME/fake-codex-runs/<thread>-<pid>.json with its argv and the SHA-256 of
// every environment value (never a value), so the harness can scan for leaked tokens.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.165.0\n");
  process.exit(0);
}
const FORBIDDEN = ["--yolo", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--worktree"];
for (const arg of argv) {
  if (FORBIDDEN.some((f) => arg === f || arg.startsWith(`${f}=`))) {
    process.stderr.write(`fake-codex: refusing ${arg}\n`);
    process.exit(2);
  }
}
const home = process.env.CODEX_HOME;
if (!home || !existsSync(home) || !statSync(home).isDirectory()) {
  process.stderr.write("fake-codex: CODEX_HOME must be an existing directory\n");
  process.exit(1);
}

function uuidv7() {
  const b = randomBytes(16);
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i += 1) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const resuming = argv[0] === "resume";
const thread = resuming ? argv[1] : uuidv7();
const workdir = flag("-C") ?? process.cwd();
const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const dir = join(home, "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
mkdirSync(dir, { recursive: true });
const existing = resuming ? readdirSync(dir).find((n) => n.endsWith(`-${thread}.jsonl`)) : undefined;
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
const rollout = join(dir, existing ?? `rollout-${stamp}-${thread}.jsonl`);
const record = (type, payload) => appendFileSync(rollout, `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`);

const runs = join(home, "fake-codex-runs");
mkdirSync(runs, { recursive: true });
const hashes = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, createHash("sha256").update(v ?? "").digest("hex")]));
writeFileSync(join(runs, `${thread}-${process.pid}.json`), JSON.stringify({ argv, cwd: process.cwd(), workdir, env_sha256: hashes }, null, 2));

if (!existing) record("session_meta", { id: thread, cwd: workdir, originator: "fake-codex", cli_version: "0.165.0" });
process.stdout.write(`\x1b[1mOpenAI Codex (fake 0.165.0)\x1b[0m  thread ${thread}\r\n`);

let turn = 0;
function runTurn(prompt) {
  turn += 1;
  const id = `turn-${turn}`;
  record("event_msg", { type: "task_started", turn_id: id });
  process.stdout.write(`• working on: ${prompt}\r\n`);
  setTimeout(() => {
    record("event_msg", { type: "task_complete", turn_id: id, last_agent_message: "(fake) done" });
    process.stdout.write("› ");
  }, 300);
}
runTurn(resuming ? "resume" : "startup");

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.replace(/\r$/, "").trim();
  if (text === "/quit") {
    record("event_msg", { type: "shutdown_complete" });
    process.exit(0);
  }
  if (text !== "") runTurn(text);
});
