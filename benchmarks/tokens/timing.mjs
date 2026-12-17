#!/usr/bin/env node
// Timing benchmark for M6-C16 (selection p95 under 10 ms on saturated scopes)
// and M6-C17 (validate, budget, write p95 under 5, 1, and 50 ms). A busy-machine
// timing is never evidence: run it only through the quiet-state preflight, as
// benchmarks/scoped-data/TIMING.md commits it.
//   node benchmarks/tokens/timing.mjs --out <result.json> [--repeats 20]

import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { referenceBudget, referenceValidate, referenceWrite } from "@kairos/context";
import { collectSystemInfo } from "../result-schema/system-info.mjs";
import { validateResult } from "../result-schema/validate.mjs";
import { loadWorld, worldContext } from "../scoped-data/lib/corpus.mjs";
import { labelDecision } from "../scoped-data/lib/placers.mjs";
import { factPools, loadManifest, loadSplit } from "../scoped-data/run.mjs";
import { loadObservedSizes, percentile, scenarioInputs } from "./scenarios.mjs";
import { selectLaunchContext } from "./select.mjs";

export const BUDGETS_MS = { select: 10, validate: 5, budget: 1, write: 50 };

export async function measure({ repeats = 20 } = {}) {
  const manifest = loadManifest();
  const world = loadWorld();
  const dev = loadSplit("dev", manifest);
  const inputs = scenarioInputs("saturated", { pools: factPools(dev), sizes: loadObservedSizes(), budgets: world.budgets });
  const select = [];
  for (let r = 0; r < repeats; r++) {
    for (const input of inputs) {
      const t = performance.now();
      selectLaunchContext(input);
      select.push(performance.now() - t);
    }
  }
  const stages = { validate: [], budget: [], write: [] };
  const base = await mkdtemp(join(tmpdir(), "kairos-timing-"));
  try {
    const places = dev.filter((i) => i.expected.outcome === "place");
    for (let r = 0; r < repeats; r++) {
      const ctx = worldContext(world, await mkdtemp(join(base, "r-")));
      for (const item of places) {
        let t = performance.now();
        const v = await referenceValidate(labelDecision(item), ctx);
        stages.validate.push(performance.now() - t);
        if (!v.ok) continue;
        t = performance.now();
        const b = await referenceBudget({ ...v.value, item_id: item.id }, ctx);
        stages.budget.push(performance.now() - t);
        if (!b.ok) continue;
        t = performance.now();
        await referenceWrite(b.value, ctx);
        stages.write.push(performance.now() - t);
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  const round = (xs) => xs.map((x) => Number(x.toFixed(4)));
  return { manifest, select: round(select), stages: Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, round(v)])) };
}

export function p95(samples) {
  return percentile([...samples].sort((a, b) => a - b), 95);
}

async function main() {
  const args = process.argv.slice(2);
  const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
  const repeats = args.includes("--repeats") ? Number(args[args.indexOf("--repeats") + 1]) : 20;
  const m = await measure({ repeats });
  const result = {
    ...collectSystemInfo({ suite: "scoped-data-timing" }),
    fixtureDigest: m.manifest.splits.dev.digest,
    variance: { method: "none", sampleCount: 1, value: null },
    measurements: [
      { name: "launch.selectMs", unit: "ms", samples: m.select, labels: { scenario: "saturated" } },
      ...Object.entries(m.stages).map(([stage, samples]) => ({ name: "stage.ms", unit: "ms", samples, labels: { stage } })),
    ],
    labels: { corpusVersion: String(m.manifest.version), corpusDigest: m.manifest.splits.dev.digest, split: "dev", repeats: String(repeats), criteria: "M6-C16,M6-C17" },
  };
  const { valid, errors } = validateResult(result);
  if (!valid) throw new Error(`timing result invalid: ${errors.join("; ")}`);
  const summary = { select: p95(m.select), ...Object.fromEntries(Object.entries(m.stages).map(([k, v]) => [k, p95(v)])) };
  const pass = Object.entries(BUDGETS_MS).every(([k, limit]) => summary[k] !== null && summary[k] < limit);
  if (out) writeFileSync(out, JSON.stringify(result) + "\n");
  console.log(JSON.stringify({ p95Ms: summary, budgetsMs: BUDGETS_MS, pass }));
  process.exit(pass ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
