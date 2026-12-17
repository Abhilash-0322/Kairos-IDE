#!/usr/bin/env node
// §5.2 row "1/10/30 idle shells, one window, four visible panes", PROXY and
// LOWER BOUND (KAI-011 R1): the Rust PTY host alone, with no daemon, no model
// process, no desktop app window, and no renderer. The gate is "Kairos CPU < 3% of
// one logical core over 5 min"; the full product can only cost more, so a pass
// here never satisfies the gate (gate at outline 4.4), while a miss is a red flag.
//
// Method (§5.2): cumulative CPU (proc_pid_rusage, ns; `ps` finds the tree) ÷ wall time over a 5-minute window,
// after a discarded warm-up. Kairos processes are the host and its session
// keepers; the shells are not Kairos and are reported separately.
//
// Usage: node benchmarks/budget/idle-cpu.mjs --sessions <n> [--runs 5] [--window-sec 300]
//          [--interval-sec 60] [--warmup-sec 30] [--out <file>]
// Host binary: KAIROS_PTY_BIN, else target/release/kairos-pty (KAIROS_PTY_HOST must be rust or unset).
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { cv, mean, parseArgs, startResult, writeResult } from "./lib/common.mjs";
import { cpuNanos, descendants, hostBinary, processTable, spawnShell, startHost } from "./lib/pty-host.mjs";

export const SUITE = "budget-idle-cpu";
export const KEEPER_FLAG = "--kairos-session-keeper";
export const SHELL_ARGV = ["/bin/zsh", "-f", "-i"];
// §5.2 memory method uses 200 columns; idle uses the same pane size.
const COLS = 200;
const ROWS = 50;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Splits the host's tree into Kairos components and shells, with CPU seconds each. */
export function classify(hostPid, table) {
  const tree = descendants(hostPid, table);
  const host = table.get(hostPid);
  if (!host) {
    throw new Error(`host pid ${hostPid} is gone`);
  }
  const keepers = tree.filter((pid) => table.get(pid).command.includes(KEEPER_FLAG));
  const shells = tree.filter((pid) => !table.get(pid).command.includes(KEEPER_FLAG));
  const sum = (pids) => pids.reduce((total, pid) => total + table.get(pid).cpu, 0);
  return {
    pids: { keepers: keepers.sort((a, b) => a - b), shells: shells.sort((a, b) => a - b) },
    cpu: { host: host.cpu, keepers: sum(keepers), shells: sum(shells) },
  };
}

/** CPU % of one logical core per component between two classified snapshots. */
export function intervalPercent(before, after, seconds) {
  const pct = (key) => Number((((after.cpu[key] - before.cpu[key]) / seconds) * 100).toFixed(6));
  const host = pct("host");
  const keepers = pct("keepers");
  return { host, keepers, kairos: Number((host + keepers).toFixed(6)), shells: pct("shells") };
}

/** A ps snapshot of the host's tree with each process's CPU replaced by nanosecond-precise seconds. */
export function snapshot(hostPid, read = cpuNanos) {
  const table = processTable();
  const pids = [hostPid, ...descendants(hostPid, table)];
  const ns = read(pids);
  for (const pid of pids) {
    const value = ns.get(pid);
    if (value === null || value === undefined) {
      throw new Error(`could not read CPU time for pid ${pid}; it exited or is not readable`);
    }
    table.get(pid).cpu = value / 1e9;
  }
  return classify(hostPid, table);
}

async function waitForPrompts(controller, sessions, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  while (sessions.some((id) => controller.output(id) === 0)) {
    if (Date.now() > until) {
      throw new Error("a shell printed nothing within 15 s");
    }
    await sleep(100);
  }
}

/** One run: fresh host, `sessions` idle shells, warm-up, then interval samples. */
export async function runOnce({ sessions, windowSec, intervalSec, warmupSec }, binary) {
  const host = await startHost({ binary });
  try {
    const ids = [];
    for (let i = 0; i < sessions; i += 1) {
      // Four visible panes: the first is focused, as in one window with a focused pane.
      ids.push(await spawnShell(host.controller, { argv: SHELL_ARGV, cols: COLS, rows: ROWS, cwd: tmpdir(), priority: i === 0 ? "focused" : "normal" }));
    }
    await waitForPrompts(host.controller, ids);
    await sleep(warmupSec * 1_000);
    let previous = snapshot(host.pid);
    const start = previous;
    if (previous.pids.keepers.length !== sessions) {
      throw new Error(`expected ${sessions} session keepers, found ${previous.pids.keepers.length}`);
    }
    let previousAt = performance.now();
    const intervals = [];
    const count = Math.max(1, Math.round(windowSec / intervalSec));
    for (let i = 0; i < count; i += 1) {
      await sleep(intervalSec * 1_000);
      const now = snapshot(host.pid);
      const at = performance.now();
      intervals.push(intervalPercent(previous, now, (at - previousAt) / 1_000));
      previous = now;
      previousAt = at;
    }
    const same = (a, b) => a.length === b.length && a.every((pid, i) => pid === b[i]);
    if (!same(start.pids.keepers, previous.pids.keepers) || !same(start.pids.shells, previous.pids.shells)) {
      throw new Error("a keeper or shell exited during the window; the run is invalid");
    }
    return { intervals, shellProcesses: previous.pids.shells.length, welcome: host.welcome };
  } finally {
    await host.stop();
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv, { sessions: 0, runs: 5, windowSec: 300, intervalSec: 60, warmupSec: 30, out: "" });
  if (!Number.isInteger(options.sessions) || options.sessions < 1) {
    throw new Error("--sessions <n> is required, such as 1, 10, or 30");
  }
  const binary = hostBinary();
  const result = startResult(SUITE);
  const runMeans = [];
  let shellProcesses = 0;
  let hostInfo = {};
  for (let run = 1; run <= options.runs; run += 1) {
    const { intervals, shellProcesses: shells, welcome } = await runOnce(options, binary);
    shellProcesses = shells;
    hostInfo = welcome?.host ?? hostInfo;
    for (const component of ["kairos", "host", "keepers", "shells"]) {
      result.measurements.push({
        name: "cpu-percent-one-core",
        unit: "percent",
        samples: intervals.map((interval) => interval[component]),
        labels: {
          component,
          sessions: String(options.sessions),
          run: String(run),
          intervalSec: String(options.intervalSec),
          excludedFromKairos: component === "shells" ? "true" : "false",
        },
      });
    }
    const kairos = mean(intervals.map((interval) => interval.kairos));
    runMeans.push(kairos);
    console.error(`sessions ${options.sessions} run ${run}: Kairos ${kairos.toFixed(3)}% (host ${mean(intervals.map((i) => i.host)).toFixed(3)}%, keepers ${mean(intervals.map((i) => i.keepers)).toFixed(3)}%), shells ${mean(intervals.map((i) => i.shells)).toFixed(3)}%`);
  }
  result.variance = { method: "cv", sampleCount: options.runs, value: Number(cv(runMeans).toFixed(4)) };
  result.labels = {
    row: "Idle CPU, 1/10/30 shells, four visible panes",
    disposition: "proxy-lower-bound",
    proxyNote: "Rust PTY host + session keepers only; no kairosd, model process, desktop app, or renderer. Cannot pass the gate; gate at outline 4.4",
    gate: "Kairos CPU < 3% of one logical core over 5 min",
    sessions: String(options.sessions),
    shellArgv: SHELL_ARGV.join(" "),
    shellProcesses: String(shellProcesses),
    paneSize: `${COLS}x${ROWS}`,
    windowSec: String(options.windowSec),
    warmupSec: String(options.warmupSec),
    hostBinary: binary,
    hostCell: "rust",
    hostImpl: String(hostInfo.impl ?? "unknown"),
    hostVersion: String(hostInfo.version ?? "unknown"),
    hostBuild: String(hostInfo.build ?? "unknown"),
    model: "none",
    method: "proc_pid_rusage user+system CPU ns delta / wall time, per interval; tree from ps ppid",
  };
  const path = writeResult(result, options.out || undefined);
  console.log(path);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
