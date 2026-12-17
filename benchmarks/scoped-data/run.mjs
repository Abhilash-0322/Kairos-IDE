#!/usr/bin/env node
// Scoped-data harness CLI (suite `scoped-data`, KAI-009).
//   node benchmarks/scoped-data/run.mjs --split dev --placer oracle [--x 800] [--out result.json] [--report report.md]
// Writes nothing but the requested outputs; every placement happens in a temp root.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateResult } from "../result-schema/validate.mjs";
import { DEFAULT_X, loadObservedSizes, runAllScenarios } from "../tokens/scenarios.mjs";
import { CORPUS_DIR, loadWorld, parseJsonl, sha256 } from "./lib/corpus.mjs";
import { runCorpus } from "./lib/harness.mjs";
import { PLACER_NAMES, placerByName } from "./lib/placers.mjs";
import { renderReport } from "./lib/report.mjs";
import { buildResult } from "./lib/result.mjs";

export function loadManifest() {
  return JSON.parse(readFileSync(new URL("MANIFEST.json", CORPUS_DIR), "utf8"));
}

/** Loads a built split and fails loudly if its bytes do not match the manifest (M10 section 9). */
export function loadSplit(split, manifest = loadManifest()) {
  const entry = manifest.splits[split];
  if (!entry) throw new Error(`unknown split "${split}"`);
  const text = readFileSync(new URL(entry.file, CORPUS_DIR), "utf8");
  const digest = `sha256:${sha256(text)}`;
  if (digest !== entry.digest) throw new Error(`${entry.file} digest ${digest} does not match MANIFEST.json ${entry.digest}`);
  return parseJsonl(text, entry.file);
}

/** Facts per scope from the dev split, for token fixtures. Test facts never feed fixtures. */
export function factPools(devItems) {
  const pools = { user: [], project: [], task: [] };
  for (const item of devItems) {
    if (item.expected.outcome === "place") pools[item.expected.accept[0].scope].push(item.expected.fact);
  }
  return pools;
}

export async function runSuite({ split, placerName, xTokens = DEFAULT_X, commit }) {
  const manifest = loadManifest();
  const world = loadWorld();
  const items = loadSplit(split, manifest);
  const placer = placerByName(placerName, items);
  const { results } = await runCorpus(placer, items, world);
  const launch = runAllScenarios({ pools: factPools(loadSplit("dev", manifest)), sizes: loadObservedSizes(), budgets: world.budgets, xTokens });
  const result = buildResult({ items, results, split, manifest, placer, xTokens, capTokens: launch.capTokens, launch, commit });
  return { result, items, results, launch };
}

function parseArgs(argv) {
  const args = { split: "dev", placer: "oracle", x: DEFAULT_X, out: null, report: null };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--split") args.split = value;
    else if (flag === "--placer") args.placer = value;
    else if (flag === "--x") args.x = Number(value);
    else if (flag === "--out") args.out = value;
    else if (flag === "--report") args.report = value;
    else throw new Error(`unknown flag ${flag}; placers: ${PLACER_NAMES.join(", ")}`);
  }
  if (!Number.isInteger(args.x) || args.x < 1) throw new Error("--x must be a positive integer");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { result, items } = await runSuite({ split: args.split, placerName: args.placer, xTokens: args.x });
  const { valid, errors } = validateResult(result);
  if (!valid) {
    console.error(`result failed schema validation:\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  const json = JSON.stringify(result, null, 2) + "\n";
  if (Buffer.byteLength(json) > 1024 * 1024) throw new Error("result exceeds 1 MiB");
  const report = renderReport(result, items);
  if (args.out) writeFileSync(args.out, json);
  if (args.report) writeFileSync(args.report, report);
  if (!args.out && !args.report) process.stdout.write(report);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error.stack ?? error.message);
    process.exit(1);
  });
}
