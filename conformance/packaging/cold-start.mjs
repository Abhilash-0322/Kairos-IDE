// SC6 / M13-C12 cold start: process launch to first painted window, under 3 s
// for the first launch after a reboot and for the worst of 10 later runs.
// "First painted window" is the renderer's window_ready call after its first
// content commits (M13 section 9.3, src-tauri lib.rs). Launch time is the Rust
// core's start in run(); the external spawn time is kept too. The report field
// names (readyToShowAt, launchToReadyToShowMs) are kept from the pre-Tauri probe.
// The app must be built with the probe feature (package-mac.mjs --features probe).
//
// A busy machine's timing is never evidence. Run this only through
// benchmarks/preflight/mac_quiet_preflight.py, as TIMING_GATES.md says.
//
// Usage: node conformance/packaging/cold-start.mjs --app <Kairos.app> --out <json> [--later-runs 10]
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { launchOnce } from "./probe-launch.mjs";

export const BUDGET_MS = 3000; // master plan §5.2 [MP]

export function evaluate(runs, budgetMs = BUDGET_MS) {
  // A run with no first-paint mark never passes.
  const ms = (run) => (run.timing.launchToReadyToShowMs == null || run.timing.spawnToReadyToShowMs == null ? Infinity : Math.max(run.timing.launchToReadyToShowMs, run.timing.spawnToReadyToShowMs));
  const [first, ...later] = runs;
  const worstLater = Math.max(...later.map(ms));
  return { firstMs: ms(first), worstLaterMs: worstLater, laterMs: later.map(ms), budgetMs, pass: ms(first) < budgetMs && worstLater < budgetMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const app = value("--app");
  const out = value("--out");
  const laterRuns = Number(value("--later-runs") ?? 10);
  if (!app || !out) {
    console.error("usage: cold-start.mjs --app <Kairos.app> --out <json> [--later-runs 10]");
    process.exit(2);
  }
  const bootSeconds = Number(/sec = (\d+)/.exec(execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" }))?.[1]);
  const uptimeS = Math.round(Date.now() / 1000 - bootSeconds);
  const runs = [];
  // The daemon never gates the first window (M13 section 8), so timing runs
  // skip staging and units to leave the account unchanged.
  for (let i = 0; i <= laterRuns; i += 1) {
    runs.push(await launchOnce(app, { env: { KAIROS_PROBE_NO_DAEMON: "1" } }));
  }
  const result = {
    measuredAt: new Date().toISOString(),
    app,
    uptimeSecondsAtFirstLaunch: uptimeS,
    // A first run counts as "after reboot" only when nothing else launched it since boot.
    firstRunIsAfterReboot: "operator attests in the log; uptime recorded above",
    ...evaluate(runs),
    runs: runs.map((r) => r.timing),
  };
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ firstMs: result.firstMs, worstLaterMs: result.worstLaterMs, pass: result.pass })}\n`);
  process.exit(result.pass ? 0 : 1);
}
