// Pure helpers for the R4 latency harness (KAI-117, M11 section 7.3): nearest-rank
// percentiles, per-batch variance, correlation IDs, echo matching, argument
// parsing, and result assembly. Nothing here starts a process or reads a clock,
// so every function is unit-tested in benchmarks/test/latency.test.mjs.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cv, mean, parseArgs } from "../budget/lib/common.mjs";

export const SUITE = "latency";
export const METRICS = ["input_to_echo", "event_to_display", "reconnect_to_usable", "snapshot_install"];

/** Default timed samples per metric; sized so --sessions 30 stays far inside heavy's 60-minute cap. */
export const DEFAULT_SAMPLES = { input_to_echo: 1000, event_to_display: 300, reconnect_to_usable: 200, snapshot_install: 300 };

/** Nearest-rank quantile, q in (0, 1]: sorted[ceil(q * n) - 1]. */
export function quantile(values, q) {
  if (values.length === 0) {
    throw new Error("quantile of no samples");
  }
  if (!(q > 0 && q <= 1)) {
    throw new Error(`quantile q must be in (0, 1], got ${q}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(q * sorted.length) - 1];
}

/** n, min, p50, p95, p99, max, mean of one metric's timed samples. */
export function summarize(values) {
  return {
    n: values.length,
    min: Math.min(...values),
    p50: quantile(values, 0.5),
    p95: quantile(values, 0.95),
    p99: quantile(values, 0.99),
    max: Math.max(...values),
    mean: mean(values),
  };
}

/** Splits samples, in the order taken, into `batches` contiguous batches of `ceil(n / batches)`. */
export function splitBatches(values, batches) {
  const count = Math.max(1, Math.min(batches, values.length));
  const size = Math.ceil(values.length / count);
  const out = [];
  for (let at = 0; at < values.length; at += size) {
    out.push(values.slice(at, at + size));
  }
  return out;
}

/** CV of per-batch medians (benchmarks/budget/README.md, SC4). */
export function batchMedianCv(values, batches) {
  const medians = splitBatches(values, batches).map((batch) => quantile(batch, 0.5));
  return { medians, cv: cv(medians) };
}

/** The run's correlation ID for one sample, e.g. `lat-1a2b3c-input_to_echo-17`. */
export function correlationId(runId, metric, index) {
  return `lat-${runId}-${metric}-${index}`;
}

/** A short run ID: 6 hex characters. */
export function newRunId(random = randomBytes) {
  return random(3).toString("hex");
}

/**
 * The bytes typed for one input_to_echo sample: letters and digits only, so
 * zsh's line editor echoes them verbatim and no completion or history fires.
 */
export function echoMarker(runId, index) {
  return `kq${runId}x${index.toString(36)}z`;
}

/** Drops CSI, OSC, and other escape sequences and C0 controls, leaving printable text. */
export function stripAnsi(text) {
  let out = text;
  for (const pattern of ESCAPES) out = out.replace(pattern, "");
  return out;
}

// OSC, CSI, DCS/SOS/PM/APC strings, two-byte escapes, then C0 controls (newline kept).
const ESCAPES = [
  // oxlint-disable-next-line no-control-regex
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,
  // oxlint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]/g,
  // oxlint-disable-next-line no-control-regex
  /\x1b[PX^_][^\x1b]*\x1b\\/g,
  // oxlint-disable-next-line no-control-regex
  /\x1b[@-Z\\-_]/g,
  // oxlint-disable-next-line no-control-regex
  /[\x00-\x08\x0b-\x1f\x7f]/g,
];

/**
 * Watches one session's output for a marker. `push` takes each output payload
 * in arrival order and returns true on the payload that completes the marker,
 * even when the shell split it across frames or wrapped it in redraw escapes.
 */
export class MarkerWatch {
  constructor(marker, limit = 65_536) {
    this.marker = marker;
    this.limit = limit;
    this.text = "";
  }

  push(payload) {
    this.text += typeof payload === "string" ? payload : Buffer.from(payload).toString("latin1");
    if (this.text.length > this.limit) {
      this.text = this.text.slice(-this.limit);
    }
    return stripAnsi(this.text).includes(this.marker);
  }
}

/** UUIDv7 (RFC 9562) for command IDs: 48-bit Unix ms, version 7, variant 10, random rest. */
export function uuidv7(now = Date.now(), random = randomBytes) {
  const bytes = random(16);
  const ms = BigInt(now);
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Parses run.mjs flags. `--samples N` sets every metric's timed count to N. */
export function parseLatencyArgs(argv) {
  const options = parseArgs(argv, {
    sessions: 0,
    samples: 0,
    warmup: -1,
    batches: 10,
    out: "",
    commitResult: false,
    lane: process.env.KAIROS_LANE || "local",
    loadLinesPerSec: 50,
    sampleTimeoutMs: 10_000,
    eventGapMs: 1_000,
  });
  if (!Number.isInteger(options.sessions) || options.sessions < 1) {
    throw new Error("--sessions <n> is required, such as 1, 10, or 30");
  }
  if (!Number.isInteger(options.samples) || options.samples < 0) {
    throw new Error("--samples must be a positive integer");
  }
  if (!Number.isInteger(options.batches) || options.batches < 1) {
    throw new Error("--batches must be a positive integer");
  }
  if (options.out && options.commitResult) {
    throw new Error("--out and --commit-result are exclusive");
  }
  const samples = Object.fromEntries(METRICS.map((m) => [m, options.samples || DEFAULT_SAMPLES[m]]));
  const smallest = Math.min(...Object.values(samples));
  const warmup = options.warmup >= 0 ? options.warmup : Math.min(20, Math.max(1, Math.floor(smallest / 10)));
  return { ...options, samples, warmup };
}

/**
 * Committed path: benchmarks/results/latency/<yyyy-mm-dd>-<lane>-<short-sha>-s<N>.json,
 * with an -hhmmss suffix when that name exists (results never overwrite).
 */
export function committedResultPath(resultsDir, result, sessions, exists = existsSync) {
  const day = result.recordedAt.slice(0, 10);
  const base = join(resultsDir, SUITE, `${day}-${result.platform.lane}-${result.commit.slice(0, 7)}-s${sessions}`);
  if (!exists(`${base}.json`)) {
    return `${base}.json`;
  }
  return `${base}-${result.recordedAt.slice(11, 19).replaceAll(":", "")}.json`;
}

/**
 * Fills a system-info result (startResult) with one measurement per metric,
 * raw timed samples in the order taken, and the batch-median variance.
 * `metrics[name]` is { samples, labels }; every label value must be a string.
 */
export function assembleResult(base, { sessions, batches, metrics, labels }) {
  const result = { ...base, measurements: [] };
  let worst = 0;
  for (const name of METRICS) {
    const metric = metrics[name];
    if (!metric || metric.samples.length === 0) {
      throw new Error(`metric ${name} has no samples`);
    }
    const { cv: value } = batchMedianCv(metric.samples, batches);
    worst = Math.max(worst, value);
    result.measurements.push({
      name,
      unit: "ms",
      samples: metric.samples.map((v) => Number(v.toFixed(4))),
      labels: {
        sessions: String(sessions),
        disposition: "proxy",
        batches: String(splitBatches(metric.samples, batches).length),
        batchCv: value.toFixed(4),
        ...metric.labels,
      },
    });
  }
  const batchCount = Math.max(...METRICS.map((m) => splitBatches(metrics[m].samples, batches).length));
  result.variance = { method: "cv", sampleCount: batchCount, value: Number(worst.toFixed(4)) };
  result.labels = { sessions: String(sessions), disposition: "proxy", ...labels };
  return result;
}

/** The printed table: one line per metric, nearest-rank p50/p95/p99 in ms. */
export function formatSummary(result) {
  const lines = [`latency, sessions ${result.labels.sessions} (proxy: KSP client, below the renderer)`];
  for (const m of result.measurements) {
    const s = summarize(m.samples);
    lines.push(`  ${m.name.padEnd(20)} n=${String(s.n).padStart(5)}  p50 ${s.p50.toFixed(2).padStart(8)}  p95 ${s.p95.toFixed(2).padStart(8)}  p99 ${s.p99.toFixed(2).padStart(8)}  max ${s.max.toFixed(2).padStart(8)} ms  batch CV ${m.labels.batchCv}`);
  }
  return lines.join("\n");
}
