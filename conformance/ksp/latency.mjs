#!/usr/bin/env node
// KSP latency harness (KAI-033). Built at outline 1.1; NOT RUN FOR EVIDENCE
// until a quiet window (M4 section 12: timing criteria need a passing
// quiet-state check; the timing run moved to Monday night). Run it only
// through `pnpm run heavy`.
//
//   M4-C9 span: client writes an `input` frame -> client receives its
//   terminal.input_ack, on the client's monotonic clock, n = 1,000, with
//   30 live sessions (optionally flooding).
//   M4-C13: hello round trip from connect to response, n = 300, 30 live sessions.
//
// Usage: pnpm run heavy -- node conformance/ksp/latency.mjs --host <kairos-pty> [--flood] [--n 1000] [--out result.json]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at === -1 ? fallback : argv[at + 1];
};
const hostBin = flag("--host", process.env.KAIROS_PTY_BIN);
const n = Number(flag("--n", "1000"));
const out = flag("--out", null);
const flood = argv.includes("--flood");
if (!hostBin) {
  console.error("latency: --host <kairos-pty binary> is required");
  process.exit(2);
}

const MAIN = fileURLToPath(new URL("../../services/kairosd/dist/main.js", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "kl-"));
const support = join(root, "s");
const sock = join(support, "run", "ksp.sock");
const daemon = spawn(process.execPath, [MAIN, "--support", support], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, KAIROS_PTY_BIN: hostBin } });
let hostPid;
daemon.stderr.on("data", (d) => {
  for (const line of String(d).split("\n")) {
    try {
      const entry = JSON.parse(line);
      if (entry.event === "host.start") hostPid = entry.pid;
    } catch {
      // Not a trace line.
    }
  }
});

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

async function connectReady() {
  for (let i = 0; i < 300; i += 1) {
    try {
      const token = readFileSync(join(support, "run", "ksp.token"), "utf8");
      const c = await ksp.KspClient.connect(sock, { timeoutMs: 20_000 });
      const hello = await c.hello({ token, role: "desktop", capabilities: ["terminal.stream", "event.push"] });
      if (hello.ok && hello.body.daemon_state === "ready") return { c, token };
      c.close();
    } catch {
      // Not ready yet.
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("kairosd never became ready");
}

try {
  const { c, token } = await connectReady();
  const body = (id, argvList) => ({ command_id: id, argv: argvList, cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "latency", agent_id: id, resume_argv: null });
  const background = flood ? ["/bin/sh", "-c", "yes kairos-latency-flood | head -c 20000000; sleep 600"] : ["/bin/cat"];
  for (let i = 0; i < 30; i += 1) {
    const res = await c.request("session.create", body(`bg-${i}`, background));
    if (!res.ok) throw new Error(`session.create: ${res.error.code}`);
  }
  const typist = await c.request("session.create", body("typist", ["/bin/cat"]));
  const key = { session_id: typist.body.session_id, runtime_epoch: typist.body.runtime_epoch };
  await c.request("session.attach", { ...key, after_seq: null, view_id: "typist" });
  const lease = await c.request("lease.acquire", { ...key, view_id: "typist", takeover: false });
  const spans = [];
  for (let seq = 1; seq <= n; seq += 1) {
    const started = performance.now();
    c.input(key, seq, lease.body.lease_gen, "x");
    await c.waitEvent((e) => e.type === "terminal.input_ack" && e.body.through_input_seq >= seq, 5_000);
    spans.push(performance.now() - started);
  }
  const hellos = [];
  for (let i = 0; i < 300; i += 1) {
    const started = performance.now();
    const probe = await ksp.KspClient.connect(sock);
    await probe.hello({ token, role: "cli" });
    hellos.push(performance.now() - started);
    probe.close();
  }
  const result = {
    harness: "conformance/ksp/latency.mjs",
    evidence: false,
    note: "Not evidence unless run in a quiet window with a passing quiet-state check (M4 section 12).",
    flood,
    input_ack_ms: { n: spans.length, p50: percentile(spans, 50), p95: percentile(spans, 95), threshold_p95: 50 },
    hello_ms: { n: hellos.length, p50: percentile(hellos, 50), p95: percentile(hellos, 95), threshold_p95: 20 },
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  c.close();
} finally {
  daemon.kill("SIGTERM");
  await new Promise((r) => daemon.once("exit", r));
  if (hostPid) {
    try {
      process.kill(hostPid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  rmSync(root, { recursive: true, force: true });
}
