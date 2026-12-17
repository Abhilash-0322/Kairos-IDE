#!/usr/bin/env node
// Lints authored items and builds the frozen splits (KAI-009 SC1, SC2, SC3, SC10).
//   node build-corpus.mjs                 lint src/*.jsonl, write dev.jsonl, test.jsonl, MANIFEST.json
//   node build-corpus.mjs --check         fail if the committed build differs from a rebuild
//   node build-corpus.mjs --lint <file>   lint one authored file and print problems

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assignSplits, CLASSES, CORPUS_DIR, GATE_OUTCOMES, itemId, lintItem, loadWorld, normalizeText, parseJsonl, placeScope, sha256 } from "../lib/corpus.mjs";

export const CORPUS_VERSION = 4;
const DEV_FRACTION = 0.24;

function lintFile(path, world) {
  const items = parseJsonl(readFileSync(path, "utf8"), path);
  const problems = [];
  const seen = new Map();
  items.forEach((item, i) => {
    for (const p of lintItem(item, world)) problems.push(`${path}:${i + 1}: ${p}`);
    const key = normalizeText(item.text ?? "") + "|" + (item.family ?? "");
    if (item.text && seen.has(key) && !item.family) problems.push(`${path}:${i + 1}: same normalized text as line ${seen.get(key)}`);
    seen.set(key, i + 1);
  });
  return { items, problems };
}

export function build() {
  const world = loadWorld();
  const srcDir = new URL("src/", CORPUS_DIR);
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".jsonl")).sort();
  let items = [];
  const problems = [];
  for (const f of files) {
    const r = lintFile(fileURLToPath(new URL(f, srcDir)), world);
    problems.push(...r.problems);
    items.push(...r.items.map((item) => ({ ...item, src: f })));
  }
  items = items.map((item) => ({ id: itemId(item), ...item }));
  const ids = new Map();
  for (const item of items) {
    if (ids.has(item.id)) problems.push(`duplicate item ${item.id} in ${item.src} and ${ids.get(item.id)}`);
    ids.set(item.id, item.src);
  }
  // Same normalized text in two families would leak across the holdout.
  const textFamily = new Map();
  for (const item of items) {
    const key = normalizeText(item.text);
    if (key === "") continue;
    const fam = item.family ?? item.id;
    const prior = textFamily.get(key);
    if (prior && prior !== fam) problems.push(`normalized text shared by families ${prior} and ${fam}: "${item.text.slice(0, 60)}"`);
    textFamily.set(key, prior ?? fam);
  }
  if (problems.length > 0) return { problems };
  const pinned = JSON.parse(readFileSync(new URL("split-pin.json", CORPUS_DIR), "utf8")).families;
  const split = assignSplits(items, { version: CORPUS_VERSION, devFraction: DEV_FRACTION, pinned });
  const out = { dev: [], test: [] };
  for (const item of items.sort((a, b) => a.id.localeCompare(b.id))) {
    const { src: _src, ...clean } = item;
    out[split.get(item.family ?? item.id)].push({ ...clean, split: split.get(item.family ?? item.id) });
  }
  const text = {};
  const manifest = { version: CORPUS_VERSION, world: `sha256:${sha256(readFileSync(new URL("world.json", CORPUS_DIR)))}`, splits: {} };
  for (const name of ["dev", "test"]) {
    text[name] = out[name].map((i) => JSON.stringify(i)).join("\n") + "\n";
    manifest.splits[name] = { file: `${name}.jsonl`, digest: `sha256:${sha256(text[name])}`, ...summarize(out[name]) };
  }
  return { problems: [], text, manifest };
}

export function summarize(items) {
  const classes = {};
  const scopes = { user: 0, project: 0, task: 0 };
  const provenance = {};
  let gate = 0;
  let reject = 0;
  let shouldPlace = 0;
  let dedupCollision = 0;
  for (const item of items) {
    classes[item.class] = (classes[item.class] ?? 0) + 1;
    provenance[item.provenance] = (provenance[item.provenance] ?? 0) + 1;
    if (GATE_OUTCOMES.has(item.expected.outcome)) gate++;
    else reject++;
    if (item.class.startsWith("dedup_") || item.class === "collision_cross_scope") dedupCollision++;
    else if (item.expected.outcome === "place") {
      shouldPlace++;
      scopes[placeScope(item)]++;
    }
  }
  return { items: items.length, gate, reject, shouldPlace, dedupCollision, scopes, classes: sortKeys(classes), provenance: sortKeys(provenance) };
}

function sortKeys(o) {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--lint") {
    const { items, problems } = lintFile(args[1], loadWorld());
    for (const p of problems) console.log(p);
    console.log(`${items.length} items, ${problems.length} problems`);
    process.exit(problems.length ? 1 : 0);
  }
  const result = build();
  if (result.problems.length) {
    for (const p of result.problems.slice(0, 200)) console.error(p);
    console.error(`${result.problems.length} problems`);
    process.exit(1);
  }
  const manifestText = JSON.stringify(result.manifest, null, 2) + "\n";
  const files = { "dev.jsonl": result.text.dev, "test.jsonl": result.text.test, "MANIFEST.json": manifestText };
  if (args[0] === "--check") {
    const stale = Object.entries(files).filter(([name, body]) => {
      try {
        return readFileSync(new URL(name, CORPUS_DIR), "utf8") !== body;
      } catch {
        return true;
      }
    });
    if (stale.length) {
      console.error(`stale built files: ${stale.map(([n]) => n).join(", ")}; run build-corpus.mjs`);
      process.exit(1);
    }
    console.log("corpus build is current");
    return;
  }
  for (const [name, body] of Object.entries(files)) writeFileSync(new URL(name, CORPUS_DIR), body);
  console.log(JSON.stringify({ dev: result.manifest.splits.dev.items, test: result.manifest.splits.test.items }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

export { CLASSES };
