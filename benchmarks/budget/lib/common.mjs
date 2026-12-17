// Shared pieces for the §5.2 budget suites (KAI-011): argument parsing,
// statistics, randomized run order, and writing one schema-valid result.
// Every suite writes raw samples; summaries are recomputed by the table generator.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectSystemInfo } from "../../result-schema/system-info.mjs";
import { validateResult } from "../../result-schema/validate.mjs";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const RESULTS_DIR = join(REPO_ROOT, "benchmarks/results");

/** Parses `--name value` and `--flag` pairs; unknown names are an error. */
export function parseArgs(argv, defaults) {
  const options = { ...defaults };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith("--")) {
      throw new Error(`unexpected argument ${flag}`);
    }
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!(key in defaults)) {
      throw new Error(`unknown flag ${flag}`);
    }
    if (typeof defaults[key] === "boolean") {
      options[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) {
      throw new Error(`${flag} needs a value`);
    }
    i += 1;
    options[key] = typeof defaults[key] === "number" ? Number(value) : value;
    if (typeof defaults[key] === "number" && !Number.isFinite(options[key])) {
      throw new Error(`${flag} must be a number, got "${value}"`);
    }
  }
  return options;
}

export function mean(values) {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function stddev(values) {
  if (values.length < 2) {
    return 0;
  }
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
}

/** Coefficient of variation (sample stddev / mean); 0 when the mean is 0. */
export function cv(values) {
  const m = mean(values);
  return m === 0 ? 0 : stddev(values) / m;
}

/** Nearest-rank percentile, p in [0, 100]. */
export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

/** Fisher-Yates with an injectable random source, so tests can fix the order. */
export function shuffle(items, random = Math.random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** `cells × runs` in randomized order (SC4). Each entry is { cell, run }. */
export function runPlan(cells, runs, random = Math.random) {
  const plan = cells.flatMap((cell) => Array.from({ length: runs }, (_, run) => ({ cell, run: run + 1 })));
  return shuffle(plan, random);
}

export function headCommit() {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

/** benchmarks/results/<suite>/<yyyy-mm-dd>-<lane>-<short-sha>[-hhmmss].json; never overwrites. */
export function defaultResultPath(suite, result) {
  const day = result.recordedAt.slice(0, 10);
  const base = join(RESULTS_DIR, suite, `${day}-${result.platform.lane}-${result.commit.slice(0, 7)}`);
  if (!existsSync(`${base}.json`)) {
    return `${base}.json`;
  }
  return `${base}-${result.recordedAt.slice(11, 19).replaceAll(":", "")}.json`;
}

/** Starts a result with the machine facts every run must carry (SC5). */
export function startResult(suite) {
  return collectSystemInfo({ suite, commit: headCommit() });
}

/**
 * Validates and writes the result. Refuses to write an invalid file or to
 * overwrite an existing one. Returns the absolute path written.
 */
export function writeResult(result, out) {
  const { valid, errors } = validateResult(result);
  if (!valid) {
    throw new Error(`result failed schema validation:\n  ${errors.join("\n  ")}`);
  }
  const path = out ? (isAbsolute(out) ? out : resolve(process.cwd(), out)) : defaultResultPath(result.suite, result);
  if (existsSync(path)) {
    throw new Error(`refusing to overwrite ${path}; a correction is a new run`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  return path;
}
