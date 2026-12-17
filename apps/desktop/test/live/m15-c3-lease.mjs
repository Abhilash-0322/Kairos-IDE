// M15-C3 live driver: input respects the lease. Runs against a probe dev app
// (vite.probe.config.mjs) that is pointed at a throwaway kairosd, whose agent
// is a recorder (`stty raw -echo; cat > received.bin`), so the file holds
// exactly the bytes the process received.
//
//   KAIROS_SUPPORT=<throwaway support> node apps/desktop/test/live/m15-c3-lease.mjs \
//     --agent <agent_id prefix> --session <session_id> --received <path> --out <result.json>
//
// A: 1,000 keystrokes with the lease, one input event each: 0 lost, 0 duplicated.
// C: a CLI attach holds the lease; 50 opens of the view: 0 automatic takeovers
//    (the CLI's lease_gen unchanged), and keys typed meanwhile send 0 input frames.
// D: 50 trials of CLI --takeover, then a Take over click in the view: 50 of 50
//    succeed, and a key typed after each arrives.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const cli = join(repo, "apps", "cli", "dist", "main.js");
const { values } = parseArgs({ options: { agent: { type: "string" }, session: { type: "string" }, received: { type: "string" }, out: { type: "string" }, opens: { type: "string", default: "50" }, takeovers: { type: "string", default: "50" } } });
if (!values.agent || !values.session || !values.received || !values.out || !process.env.KAIROS_SUPPORT) {
  console.error("usage: KAIROS_SUPPORT=<support> m15-c3-lease.mjs --agent <id prefix> --session <id> --received <path> --out <json>");
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stderr.write(`m15-c3: ${line}\n`);

async function probe(command) {
  const res = await fetch("http://localhost:5173/__kairos_probe", { method: "POST", body: JSON.stringify(command) });
  const body = await res.json();
  if (!res.ok) throw new Error(`probe ${command.op}: ${JSON.stringify(body)}`);
  return body;
}
const terminal = () => probe({ op: "terminal" });
const sentInput = async () => (await probe({ op: "sent" })).sentKinds["bin:input"] ?? 0;
const received = () => { try { return readFileSync(values.received); } catch { return Buffer.alloc(0); } };
const receivedLength = () => { try { return statSync(values.received).size; } catch { return 0; } };

function leaseGen() {
  const out = spawnSync(process.execPath, [cli, "session", "list", "--json"], { encoding: "utf8", env: process.env });
  const row = JSON.parse(out.stdout).sessions.find((s) => s.session_id === values.session);
  if (row === undefined) throw new Error(`session ${values.session} not listed`);
  return row.lease_gen;
}

async function until(what, check, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

/** Closes the pane if open, then opens the agent's row; resolves once the view has a terminal. */
async function reopen() {
  await probe({ op: "click", selector: "button[data-command=close-view]" });
  await sleep(200);
  const clicked = await probe({ op: "click", selector: ".agent-row", text: values.agent });
  if (!clicked.clicked) throw new Error("agent row not found");
  await until("terminal ready", async () => (await terminal()).ready === true);
}

/** A CLI attach with --takeover that keeps the lease until killed (stdin stays open). */
function cliTakeover() {
  const child = spawn(process.execPath, [cli, "session", "attach", values.session, "--epoch", "1", "--takeover"], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  child.stdout.resume();
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  return { child, stderr: () => stderr, stop: () => { child.stdin.end(); child.kill("SIGTERM"); } };
}

const result = { started_at: new Date().toISOString(), session: values.session, parts: {} };

// A: 1,000 keystrokes with the lease.
await reopen();
await until("lease held", async () => (await terminal()).leaseHeld === true);
const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const thousand = Array.from({ length: 1_000 }, (_, i) => alphabet[i % alphabet.length]).join("");
const beforeA = received().length;
const framesBeforeA = await sentInput();
const typed = await probe({ op: "keys", text: thousand });
await until("1,000 bytes received", () => receivedLength() >= beforeA + 1_000, 60_000).catch(() => null);
await sleep(1_000); // Any duplicate would land after the first 1,000.
const gotA = received().subarray(beforeA).toString("latin1");
result.parts.A = {
  typed: typed.typed,
  received: gotA.length,
  lost: Math.max(0, 1_000 - gotA.length),
  duplicated: Math.max(0, gotA.length - 1_000),
  exact: gotA === thousand,
  input_frames: (await sentInput()) - framesBeforeA,
};
log(`A ${JSON.stringify(result.parts.A)}`);

// C: a CLI holds the lease; 50 opens, no automatic takeover, no input frames.
const genBeforeC = leaseGen();
let holder = cliTakeover();
const cliGen = await until("CLI takes the lease", () => { const g = leaseGen(); return g > genBeforeC ? g : null; }, 15_000);
await sleep(500);
const genC = leaseGen();
const framesBeforeC = await sentInput();
const bytesBeforeC = receivedLength();
const opens = [];
for (let i = 0; i < Number(values.opens); i += 1) {
  await reopen();
  const offered = await until("Take over offered", async () => {
    const report = await probe({ op: "report" });
    return report.buttons.includes("Take over") && report.text.includes("Input held by another client") ? report : null;
  }).catch(() => null);
  const state = await terminal();
  await probe({ op: "keys", text: "zzzzzzzzzz" });
  await sleep(150);
  opens.push({ offered: offered !== null, view_lease: state.leaseHeld, lease_gen: leaseGen() });
}
await sleep(500);
result.parts.C = {
  opens: opens.length,
  take_over_offered: opens.filter((o) => o.offered).length,
  view_held_lease: opens.filter((o) => o.view_lease).length,
  automatic_takeovers: opens.filter((o) => o.lease_gen !== genC).length,
  input_frames_sent: (await sentInput()) - framesBeforeC,
  bytes_received: receivedLength() - bytesBeforeC,
  cli_lease_gen: genC,
  cli_first_gen: cliGen,
};
log(`C ${JSON.stringify(result.parts.C)}`);

// D: 50 Take over clicks, each after a fresh CLI --takeover.
const takeovers = [];
for (let i = 0; i < Number(values.takeovers); i += 1) {
  holder.stop();
  holder = cliTakeover();
  const before = leaseGen();
  await until("CLI takes the lease", () => leaseGen() > before, 15_000).catch(() => null);
  const cliHeld = leaseGen();
  await reopen();
  await until("Take over offered", async () => (await probe({ op: "report" })).buttons.includes("Take over")).catch(() => null);
  const clicked = await probe({ op: "click", selector: ".notice button", text: "Take over" });
  const held = await until("view holds the lease", async () => (await terminal()).leaseHeld === true, 10_000).catch(() => false);
  const afterGen = leaseGen();
  const bytes = receivedLength();
  await probe({ op: "keys", text: "T" });
  const arrived = await until("key after takeover arrives", () => receivedLength() === bytes + 1, 10_000).catch(() => false);
  takeovers.push({ clicked: clicked.clicked, view_holds: held === true, lease_gen_advanced: afterGen > cliHeld, key_arrived: arrived === true });
}
holder.stop();
result.parts.D = {
  trials: takeovers.length,
  succeeded: takeovers.filter((t) => t.clicked && t.view_holds && t.lease_gen_advanced && t.key_arrived).length,
  failures: takeovers.map((t, i) => ({ i, ...t })).filter((t) => !(t.clicked && t.view_holds && t.lease_gen_advanced && t.key_arrived)),
};
log(`D ${JSON.stringify({ trials: result.parts.D.trials, succeeded: result.parts.D.succeeded })}`);

result.finished_at = new Date().toISOString();
result.pass = result.parts.A.exact && result.parts.A.lost === 0 && result.parts.A.duplicated === 0
  && result.parts.C.automatic_takeovers === 0 && result.parts.C.input_frames_sent === 0 && result.parts.C.bytes_received === 0
  && result.parts.D.succeeded === Number(values.takeovers);
writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ pass: result.pass, A: result.parts.A, C: result.parts.C, D: { trials: result.parts.D.trials, succeeded: result.parts.D.succeeded } }));
process.exit(result.pass ? 0 : 1);
