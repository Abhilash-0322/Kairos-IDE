// ID: BEN-R9
// R9 comparison metrics (GATES.md section 4). Informational only; never passes or fails a cell.
// Counts only inside mac_quiet_preflight.py (conformance/pty/TIMING.md). --quick shortens every
// workload for a smoke run whose numbers are not evidence.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { REPO, baseEnv, cell, spawnChild, startHost, uuid } from "../lib/harness.mjs";
import { rssKiB } from "../lib/proc.mjs";
import { median, verdict, writeResult } from "./common.mjs";

function cpuSeconds(pid) {
  const text = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
  const parts = text.split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function sourceLines(paths) {
  let lines = 0;
  const walk = (path) => {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path)) {
        walk(join(path, name));
      }
      return;
    }
    if (!/\.(ts|rs|mjs|js)$/.test(path) || /\.test\./.test(path)) {
      return;
    }
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const t = line.trim();
      if (t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*")) {
        lines += 1;
      }
    }
  };
  paths.filter(existsSync).forEach(walk);
  return lines;
}

function bytesUnder(path) {
  if (!existsSync(path)) {
    return 0;
  }
  const stat = statSync(path);
  return stat.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + bytesUnder(join(path, name)), 0) : stat.size;
}

async function idleShells(c, count) {
  const keys = [];
  for (let i = 0; i < count; i += 1) {
    const key = { session_id: uuid(), runtime_epoch: 1 };
    const shell = process.platform === "win32" ? ["cmd.exe"] : ["/bin/sh", "-i"];
    await c.request("pty.spawn", { ...key, cols: 200, rows: 50, argv: shell, cwd: REPO, env: { ...baseEnv(REPO), PS1: "$ " }, lease_gen: 1 });
    keys.push(key);
  }
  return keys;
}

async function endAll(c, keys) {
  for (const key of keys) {
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  }
}

function slope(points) {
  const n = points.length;
  const mx = points.reduce((s, p) => s + p[0], 0) / n;
  const my = points.reduce((s, p) => s + p[1], 0) / n;
  const num = points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0);
  const den = points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return { perSession: num / den, intercept: my - (num / den) * mx };
}

export async function run({ args }) {
  const quick = args.includes("--quick");
  const reps = quick ? 2 : 5;
  const idleSeconds = quick ? 10 : 300;
  const measurements = [];
  const add = (name, unit, samples, labels = {}) => measurements.push({ name, unit, samples: samples.map((s) => Number(Number(s).toFixed(3))), labels });

  const startup = [];
  const fixed = [];
  const perSession = [];
  const idleCpu = [];
  const single = [];
  const aggregate = [];
  const aggregateDelivered = [];
  const aggregateOverruns = [];
  for (let rep = 0; rep < (quick ? 3 : 20); rep += 1) {
    const started = performance.now();
    const host = await startHost({ model: "none" });
    const c = await host.connect();
    startup.push(performance.now() - started);
    await c.close();
    await host.stop();
  }
  for (let rep = 0; rep < reps; rep += 1) {
    const host = await startHost({ model: "none" });
    const c = await host.connect();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    fixed.push((await rssKiB(host.pid)) / 1_024);
    const points = [[0, fixed[fixed.length - 1]]];
    let keys = [];
    for (const target of [1, 10, 30]) {
      keys = keys.concat(await idleShells(c, target - keys.length));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      points.push([target, (await rssKiB(host.pid)) / 1_024]);
    }
    perSession.push(slope(points).perSession);
    const cpu0 = cpuSeconds(host.pid);
    const wall0 = performance.now();
    await new Promise((resolve) => setTimeout(resolve, idleSeconds * 1_000));
    idleCpu.push(((cpuSeconds(host.pid) - cpu0) / ((performance.now() - wall0) / 1_000)) * 100);
    await endAll(c, keys);

    const size = quick ? 32 * 1_048_576 : 256 * 1_048_576;
    let t0 = performance.now();
    const one = await spawnChild(c, "stream", [size, 31]);
    await c.waitExit(one.key, 300_000, "R9 throughput-single: the stream exits");
    single.push(one.stream.bytes / 1_048_576 / ((performance.now() - t0) / 1_000));
    c.streams.clear();

    const each = quick ? 4 * 1_048_576 : 32 * 1_048_576;
    t0 = performance.now();
    const many = [];
    // This stage times the host, not the reader. One reader behind 30 lossy streams overruns most
    // of them (M2 §8.2 F3), and an overrun subscription never delivers its stream.exit (M2 §7.8).
    // Lossless does not help: an exited session's unread tail is dropped once it is not among the
    // newest max_retained_streams (M2 §6). So the stage waits for each session.state "exited",
    // which reaches the controller with or without a subscription (M2 §7.7). Both hosts publish it
    // only after reading the session's last output and appending its stream.exit (M2 §7.6 exit
    // order). A lagging reader may still get that state before its own queued stream.exit.
    // The stage counts the bytes the children wrote.
    const from = c.events.length;
    for (let i = 0; i < 30; i += 1) {
      many.push(await spawnChild(c, "stream", [each, 40 + i]));
    }
    await Promise.all(many.map((kid, i) => c.waitEvent("session.state", (b) => b.session_id === kid.key.session_id && b.state === "exited", 300_000, `R9 throughput-aggregate: session ${i} exits`, from)));
    aggregate.push((30 * each) / 1_048_576 / ((performance.now() - t0) / 1_000));
    aggregateDelivered.push(many.reduce((sum, kid) => sum + kid.stream.bytes, 0) / 1_048_576);
    aggregateOverruns.push(many.reduce((sum, kid) => sum + kid.stream.overruns.length, 0));
    c.streams.clear();
    await c.close();
    await host.stop();
  }
  const isNode = cell() === "node";
  const integration = isNode
    ? sourceLines([join(REPO, "services/kairos-pty/src"), join(REPO, "packages/ksp/src/pty")])
    : sourceLines([join(REPO, "services/kairos-pty/rust/src"), join(REPO, "services/kairos-pty/rust/build.rs")]);
  // The installed node-pty, whatever its pinned version; a missing path would count as 0 bytes.
  const nodePty = isNode ? dirname(createRequire(join(REPO, "services/kairos-pty/package.json")).resolve("node-pty/package.json")) : "";
  const packageBytes = isNode
    ? bytesUnder(join(REPO, "services/kairos-pty/dist")) + bytesUnder(join(nodePty, "lib")) +
      bytesUnder(join(nodePty, "prebuilds", `${process.platform}-${process.arch}`))
    : bytesUnder(join(REPO, "target/release", process.platform === "win32" ? "kairos-pty.exe" : "kairos-pty"));

  add("startup", "ms", startup);
  add("fixed-memory", "MiB", fixed);
  add("memory-per-session", "MiB", perSession, { shells: "0,1,10,30 idle /bin/sh" });
  add("idle-cpu", "percent-core", idleCpu, { sessions: "30", seconds: String(idleSeconds) });
  add("throughput-single", "MiB/s", single);
  add("throughput-aggregate", "MiB/s", aggregate, { sessions: "30", basis: "bytes written / time to the last session.state exited" });
  add("throughput-aggregate-delivered", "MiB", aggregateDelivered, { sessions: "30", note: "bytes the one lossy reader received; the rest were declared lost by stream.overrun" });
  add("throughput-aggregate-overruns", "count", aggregateOverruns, { sessions: "30" });
  add("integration-code", "lines", [integration]);
  add("package-size", "bytes", [packageBytes]);
  const file = writeResult({ gate: "R9", pass: true, primary: "startup", measurements, labels: { quick: String(quick), reps: String(reps) } });
  return verdict("R9", true, `startup ${median(startup).toFixed(0)} ms, fixed ${median(fixed).toFixed(1)} MiB, +${median(perSession).toFixed(3)} MiB/session, idle CPU ${median(idleCpu).toFixed(2)}%, ${median(single).toFixed(0)} MiB/s single, ${median(aggregate).toFixed(0)} MiB/s aggregate, ${integration} lines, ${packageBytes} bytes`, file);
}
