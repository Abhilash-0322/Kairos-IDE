// Shared plumbing for stress, timing, and comparison runs (GATES.md sections 3 to 5).
// Every run writes one KAI-004 v1 result with raw samples.
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSystemInfo } from "../../../benchmarks/result-schema/system-info.mjs";
import { validateResult } from "../../../benchmarks/result-schema/validate.mjs";
import { REPO, cell } from "../lib/harness.mjs";
import { hostFootprint, hostRows, rssKiB } from "../lib/proc.mjs";

export function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return null;
  }
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

export function stddev(samples) {
  if (samples.length < 2) {
    return 0;
  }
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return Math.sqrt(samples.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (samples.length - 1));
}

export function median(samples) {
  return percentile(samples, 50);
}

/** Samples a process's RSS every `intervalMs` until stopped. */
export function rssSampler(pid, intervalMs = 1_000) {
  const samples = [];
  const started = performance.now();
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const kib = await rssKiB(pid);
      if (Number.isFinite(kib) && kib > 0) {
        samples.push({ t: (performance.now() - started) / 1_000, mib: kib / 1_024 });
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  };
  const done = loop();
  return {
    samples,
    async stop() {
      stopped = true;
      await done;
      return samples;
    },
  };
}

/**
 * Samples a host's footprint (host plus session keepers, `hostFootprint`) every `intervalMs`.
 * Each sample keeps the per-process breakdown. On Windows (Phase P) it falls back to the host alone.
 */
export function footprintSampler(hostPid, intervalMs = 1_000) {
  const samples = [];
  const started = performance.now();
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const t = (performance.now() - started) / 1_000;
      if (process.platform === "win32") {
        const kib = await rssKiB(hostPid);
        if (Number.isFinite(kib) && kib > 0) {
          samples.push({ t, mib: kib / 1_024, hostMiB: kib / 1_024, keeperMiB: 0, keepers: 0, members: [] });
        }
      } else {
        const fp = hostFootprint(await hostRows(hostPid), hostPid);
        if (fp.totalKiB !== null && fp.totalKiB > 0) {
          samples.push({ t, mib: fp.totalKiB / 1_024, hostMiB: fp.hostKiB / 1_024, keeperMiB: fp.keeperKiB / 1_024, keepers: fp.keeperCount, members: fp.members });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  };
  const done = loop();
  return {
    samples,
    async stop() {
      stopped = true;
      await done;
      return samples;
    },
  };
}

/**
 * Writes a result. `gate` is the GATES.md gate id, `pass` the verdict, and
 * `measurements` the raw samples. With KAIROS_RECORD=1 the file goes to
 * benchmarks/results/pty-conformance/; otherwise to a temporary directory.
 */
export function writeResult({ gate, pass, measurements, labels = {}, primary }) {
  const result = collectSystemInfo({ suite: "pty-conformance", fixtures: join(REPO, "conformance/pty/children") });
  const main = measurements.find((m) => m.name === primary) ?? measurements[0];
  const values = main ? main.samples : [];
  result.variance = { method: values.length > 1 ? "stddev" : "none", sampleCount: Math.max(1, values.length), value: values.length > 1 ? stddev(values) : null };
  result.measurements = measurements;
  result.labels = { gate, cell: `${cell()}/${process.platform}`, result: pass ? "pass" : "fail", ...labels };
  const { valid, errors } = validateResult(result);
  if (!valid) {
    throw new Error(`result failed KAI-004 validation: ${errors.join("; ")}`);
  }
  // benchmarks/README.md: <yyyy-mm-dd>-<lane>-<short-sha>, as ci-local names it, then gate, cell, and time,
  // because one commit carries several runs of several gates.
  const at = result.recordedAt;
  const dir = process.env.KAIROS_RECORD === "1" ? join(REPO, "benchmarks/results/pty-conformance") : join(tmpdir(), "kairos-pty-results");
  mkdirSync(dir, { recursive: true });
  const name = `${at.slice(0, 10)}-${result.platform.lane}-${result.commit.slice(0, 7)}-${gate}-${cell().replace(":", "_")}-${at.slice(11, 19).replaceAll(":", "")}.json`;
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  return file;
}

export function verdict(gate, pass, summary, file) {
  console.log(`${pass ? "PASS" : "FAIL"} ${gate} ${summary}`);
  console.log(`  result: ${file}`);
  return pass;
}
