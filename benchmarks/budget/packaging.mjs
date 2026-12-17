#!/usr/bin/env node
// §5.2 Packaging row for the R2 budget suite (KAI-117): turns the packaging
// harnesses' own JSON into one result.v1 file, so evaluate.mjs can read it.
// It measures nothing itself and changes neither harness:
//   --size        output of conformance/packaging/size-breakdown.mjs --out
//                 -> installer-size (MiB), one sample per artifact (dmg, updater)
//   --cold-start  output of conformance/packaging/cold-start.mjs --out
//                 -> cold-start (ms), one sample per launch; the gate uses the
//                    larger of in-process and spawn time (TIMING_GATES.md)
// A cold-start file only counts when it was run as TIMING_GATES.md says:
// a probe build, the first launch after a reboot, inside the quiet preflight.
//
// Usage: node benchmarks/budget/packaging.mjs (--size <file> | --cold-start <file>) [--out <file>]
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs, startResult, writeResult } from "./lib/common.mjs";
import { sha256 } from "./lib/evaluate-lib.mjs";

export const SUITE = "budget-packaging";
const MIB = 1_048_576;

/** installer-size measurements from a size-breakdown.mjs report. */
export function sizeMeasurements(report) {
  const artifacts = Object.entries(report.artifacts ?? {});
  if (artifacts.length === 0) {
    throw new Error("size report has no artifacts");
  }
  return artifacts.map(([artifact, entry]) => {
    if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) {
      throw new Error(`size report artifact ${artifact} has no byte count`);
    }
    return { name: "installer-size", unit: "MiB", samples: [Number((entry.bytes / MIB).toFixed(4))], labels: { artifact, bytes: String(entry.bytes), file: String(entry.file ?? "") } };
  });
}

/** cold-start measurements from a cold-start.mjs report: run 1 is the first launch. */
export function coldStartMeasurements(report) {
  const runs = report.runs ?? [];
  if (runs.length < 2) {
    throw new Error("cold-start report needs the first launch and at least one later run");
  }
  // The gate takes the larger of the two clocks; a run with no first-paint mark never passes.
  const ms = (t) => (t.launchToReadyToShowMs == null || t.spawnToReadyToShowMs == null ? null : Math.max(t.launchToReadyToShowMs, t.spawnToReadyToShowMs));
  const values = runs.map(ms);
  const missing = values.findIndex((v) => v === null);
  if (missing !== -1) {
    throw new Error(`cold-start run ${missing + 1} has no window_ready mark; the run fails the gate and is not a measurement`);
  }
  return [
    { name: "cold-start", unit: "ms", samples: [values[0]], labels: { launch: "first", uptimeSecondsAtFirstLaunch: String(report.uptimeSecondsAtFirstLaunch ?? "unknown") } },
    { name: "cold-start", unit: "ms", samples: values.slice(1), labels: { launch: "later" } },
  ];
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv, { size: "", coldStart: "", out: "" });
  if (Boolean(options.size) === Boolean(options.coldStart)) {
    throw new Error("give exactly one of --size <size-breakdown.json> or --cold-start <cold-start.json>");
  }
  const input = options.size || options.coldStart;
  const bytes = readFileSync(input);
  const report = JSON.parse(bytes.toString("utf8"));
  const result = startResult(SUITE);
  result.measurements = options.size ? sizeMeasurements(report) : coldStartMeasurements(report);
  result.variance = { method: "none", sampleCount: 1, value: null };
  result.labels = {
    row: "Packaging",
    gate: "Installer < 300 MiB; cold start < 3 s",
    kind: options.size ? "size" : "cold-start",
    input,
    inputSha256: sha256(bytes),
    measuredAt: String(report.measuredAt ?? "unknown"),
    ...(options.coldStart ? { app: String(report.app ?? "unknown"), firstRunIsAfterReboot: String(report.firstRunIsAfterReboot ?? "unknown") } : {}),
  };
  const path = writeResult(result, options.out || undefined);
  console.log(path);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
