// M11 section 7: committed benchmark results (`benchmarks/results/<suite>/*.json`, result.v1).
// Reports read them and never write them. A file that is not a result.v1 object is skipped and
// counted, so one bad file never fails a report.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./artifacts.js";

export interface Measurement {
  name: string;
  unit: string;
  samples: number[];
  labels?: Record<string, unknown>;
}

export interface BenchmarkResult {
  schemaVersion: 1;
  suite: string;
  commit: string;
  recordedAt: string;
  platform: { os: string; osVersion: string; arch: string; lane: string; proxyFor: string | null };
  hardware: { model: string; cpu: string; logicalCores: number; memoryBytes: number };
  powerMode: { source: string; profile: string | null };
  fixtureDigest: string;
  variance: { method: string; sampleCount: number; value: number | null };
  measurements: Measurement[];
  labels?: Record<string, unknown>;
}

export interface LoadedResult {
  /** Path relative to the results root, with forward slashes. */
  file: string;
  sha256: string;
  result: BenchmarkResult;
}

export interface SuiteRead {
  results: LoadedResult[];
  skipped: number;
}

function isResult(v: unknown, suite: string): v is BenchmarkResult {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return r["schemaVersion"] === 1 && r["suite"] === suite && typeof r["recordedAt"] === "string" && typeof r["commit"] === "string" && Array.isArray(r["measurements"]);
}

/** Every result of one suite, oldest first (by recordedAt, then file name). */
export async function readSuite(resultsRoot: string, suite: string, signal?: AbortSignal): Promise<SuiteRead> {
  const dir = join(resultsRoot, suite);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return { results: [], skipped: 0 };
  }
  const results: LoadedResult[] = [];
  let skipped = 0;
  for (const name of names) {
    signal?.throwIfAborted();
    try {
      const text = await readFile(join(dir, name), "utf8");
      const parsed = JSON.parse(text) as unknown;
      if (!isResult(parsed, suite)) {
        skipped += 1;
        continue;
      }
      results.push({ file: `${suite}/${name}`, sha256: sha256(text), result: parsed });
    } catch {
      skipped += 1;
    }
  }
  results.sort((a, b) => a.result.recordedAt.localeCompare(b.result.recordedAt) || a.file.localeCompare(b.file));
  return { results, skipped };
}

/** The newest result whose top-level labels match every given label (string compare). */
export function newest(results: readonly LoadedResult[], labels: Record<string, string> = {}): LoadedResult | null {
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i] as LoadedResult;
    const own = r.result.labels ?? {};
    if (Object.entries(labels).every(([k, v]) => String(own[k]) === v)) return r;
  }
  return null;
}
